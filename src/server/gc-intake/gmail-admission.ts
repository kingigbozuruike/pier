import { createHash } from "node:crypto";
import type { Db } from "../db/pool";
import type { GmailHeaderPage } from "../mail/gmail-readonly";
import { authenticatedSender, gmailAuthentication } from "./gmail-authentication";
import { replySenderMatches } from "./trade-directory";

const batchLimit = 50;
const excerptLimit = 4096;
const excerptCountLimit = 3;
const providerId = /^[A-Za-z0-9_-]{1,128}$/;

export type GmailListing = {
  messageId: string;
  threadId: string;
  labelIds?: readonly string[];
};

export type GmailMetadata = {
  from: string;
  to: readonly string[];
  subject: string;
  inReplyTo?: string;
  references?: readonly string[];
  authenticatedSender?: string;
  invalid?: boolean;
};

export interface GmailAdmissionSource {
  getHeaders(messageId: string): Promise<GmailMetadata>;
  getCandidateExcerpt?(messageId: string, maxBytes: number): Promise<Uint8Array>;
}

type Correspondence = {
  projectId: string;
  threadId: string;
  sender: string;
  referenceIds: readonly string[];
};

export type ProjectSignal = {
  projectId: string;
  jobIds: readonly string[];
  expectedSenders: readonly string[];
  subjectPhrases?: readonly string[];
};

export type AdmissionPolicy = {
  mailboxAddress: string;
  knownThreads: readonly Correspondence[];
  projects: readonly ProjectSignal[];
  excludedLabels?: readonly string[];
};

type Decision =
  | { tier: "exclude"; reason: "excluded_label" | "unrelated" }
  | { tier: "known"; reason: "known_reply"; projectId: string }
  | { tier: "candidate"; reason: "project_candidate"; suggestedProjectId: string }
  | { tier: "ambiguous"; reason: "unverified_sender" | "participant_mismatch" | "reference_mismatch" |
      "multiple_projects" | "insufficient_signals" | "invalid_metadata" };

type Binding = { orgId: string; bindingId: string };
type Options = { retentionMinutes: number; dedupRetentionMinutes?: number; allowCandidateExcerpts?: boolean };
type Result = { messageId: string; decision: Decision; excerpt?: Uint8Array; excerptUnavailable?: true };

const normalize = (address: string) => address.trim().toLowerCase();
const equalsAddress = (left: string, right: string) => normalize(left) === normalize(right);
const address = /^[^\s<>,;@]+@[^\s<>,;@]+$/;
const parseAddress = (value: string) => {
  const trimmed = value.trim();
  const candidate = /^(?:"(?:[^"\\]|\\.)*"\s*|[^"<>,;]*)<([^<>]+)>$/.exec(trimmed)?.[1] ?? trimmed;
  return address.test(candidate) ? candidate : "";
};

export function admissionHeaders(message: GmailHeaderPage[number]): GmailMetadata {
  let invalid = false;
  const one = (name: string) => {
    const hits = message.headers.filter((item) => item.name.toLowerCase() === name);
    if (hits.length > 1 || hits.some(({ value }) => /[\r\n\0]/.test(value))) invalid = true;
    return hits[0]?.value ?? "";
  };
  const from = parseAddress(one("from"));
  const to = parseAddress(one("to"));
  const subject = one("subject");
  const messageId = one("message-id");
  const inReplyTo = one("in-reply-to").trim();
  const refs = one("references").trim();
  const references = refs ? refs.split(/[ \t]+/) : [];
  const reference = /^<[^<>\s]+>$/;
  // Gmail's own result for this message; the header is optional, and only a passing result names a
  // verified sender, so a mailbox that carries none leaves every sender unverified as before.
  const authentication = gmailAuthentication(one("authentication-results"));
  return {
    from, to: to ? [to] : [], subject, inReplyTo: inReplyTo || undefined, references,
    authenticatedSender: authenticatedSender(from, authentication),
    invalid: invalid || !from || !to || (!!messageId && !reference.test(messageId.trim())) ||
      (!!inReplyTo && !reference.test(inReplyTo)) || references.some((id) => !reference.test(id)),
  };
}

function containsToken(text: string, token: string, edge: string) {
  const literal = token.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return literal !== "" && new RegExp(`(?:^|[^${edge}])${literal}(?:$|[^${edge}])`, "i").test(text);
}

function route(item: GmailListing, headers: GmailMetadata, policy: AdmissionPolicy): Decision {
  if (headers.invalid || headers.from.length > 320 || headers.to.length > 10 ||
      headers.to.some((to) => to.length > 320) || headers.subject.length > 512 ||
      (headers.authenticatedSender?.length ?? 0) > 320 || (headers.inReplyTo?.length ?? 0) > 512 ||
      (headers.references?.length ?? 0) > 32 || headers.references?.some((ref) => ref.length > 512)) {
    return { tier: "ambiguous", reason: "invalid_metadata" };
  }

  const verified = headers.authenticatedSender !== undefined &&
    equalsAddress(headers.authenticatedSender, headers.from);
  const addressed = headers.to.length === 1 && headers.to.some((to) => equalsAddress(to, policy.mailboxAddress));
  const known = policy.knownThreads.filter((thread) => thread.threadId === item.threadId);
  const refs = [headers.inReplyTo, ...(headers.references ?? [])].filter((ref) => ref !== undefined);
  if (known.length) {
    if (!verified) return { tier: "ambiguous", reason: "unverified_sender" };
    // A directory contact with a plus-addressed address also answers from its base mailbox.
    const expected = known.filter((thread) => addressed && replySenderMatches(thread.sender, headers.from));
    if (!expected.length) return { tier: "ambiguous", reason: "participant_mismatch" };
    const matched = expected.filter((thread) =>
      refs.length > 0 && refs.every((ref) => thread.referenceIds.includes(ref)));
    const [match] = matched;
    return match && matched.length === 1
      ? { tier: "known", reason: "known_reply", projectId: match.projectId }
      : { tier: "ambiguous", reason: "reference_mismatch" };
  }
  if (policy.knownThreads.some((thread) => refs.some((ref) => thread.referenceIds.includes(ref)))) {
    return { tier: "ambiguous", reason: "reference_mismatch" };
  }

  const hits = policy.projects.filter((project) =>
    project.jobIds.some((id) => containsToken(headers.subject, id, "a-z0-9_-")));
  const expectedSender = (project: ProjectSignal) =>
    project.expectedSenders.some((sender) => equalsAddress(sender, headers.from));
  if (new Set(hits.map((hit) => hit.projectId)).size > 1) return { tier: "ambiguous", reason: "multiple_projects" };
  const hit = hits[0];
  if (!hit) {
    const vague = /^(?:(?:re|fwd?)\s*:\s*)*(?:see attached[.!]?|attached[.!]?|update[.!]?)?$/i.test(headers.subject.trim());
    return vague && policy.projects.some(expectedSender)
      ? { tier: "ambiguous", reason: "insufficient_signals" }
      : { tier: "exclude", reason: "unrelated" };
  }
  if (headers.authenticatedSender && !verified) return { tier: "ambiguous", reason: "unverified_sender" };
  if (!addressed) return { tier: "ambiguous", reason: "participant_mismatch" };
  const independentPhrase = hit.subjectPhrases?.some((phrase) =>
    !policy.projects.some((project) => project.jobIds.some((id) => containsToken(phrase, id, "a-z0-9_-"))) &&
    containsToken(headers.subject, phrase, "a-z0-9"));
  if ((verified && expectedSender(hit)) || independentPhrase) {
    return { tier: "candidate", reason: "project_candidate", suggestedProjectId: hit.projectId };
  }
  return { tier: "ambiguous", reason: "insufficient_signals" };
}

function excludedLabel(item: GmailListing, policy: AdmissionPolicy) {
  return item.labelIds?.some((label) => policy.excludedLabels?.includes(label)) === true;
}

export function classifyGmailMetadata(item: GmailListing, headers: GmailMetadata, policy: AdmissionPolicy): Decision {
  return excludedLabel(item, policy) ? { tier: "exclude", reason: "excluded_label" } : route(item, headers, policy);
}

export async function purgeExpiredGmailAdmissionMarkers(db: Db, binding: Binding) {
  await db.query(
    "delete from gc_gmail_admission_markers where org_id = $1 and binding_id = $2 and expires_at <= now()",
    [binding.orgId, binding.bindingId],
  );
}

export async function admitGmailBatch(
  db: Db, binding: Binding, source: GmailAdmissionSource, listings: readonly GmailListing[],
  policy: AdmissionPolicy, options: Options,
) {
  const dedupMinutes = options.dedupRetentionMinutes ?? options.retentionMinutes;
  if (listings.length > batchLimit || listings.some((item) =>
    !providerId.test(item.messageId) || !providerId.test(item.threadId) || (item.labelIds?.length ?? 0) > 100) ||
      !Number.isInteger(options.retentionMinutes) || options.retentionMinutes < 1 || options.retentionMinutes > 1440 ||
      !Number.isInteger(dedupMinutes) || dedupMinutes < 1 || dedupMinutes > options.retentionMinutes) {
    throw new Error("Gmail admission batch or retention limit exceeded");
  }
  await purgeExpiredGmailAdmissionMarkers(db, binding);
  const decisions = new Map<string, Result>();
  for (const item of listings) {
    const key = createHash("sha256").update(item.messageId).digest("hex");
    if (decisions.has(key)) continue;
    const scope = [binding.orgId, binding.bindingId, key];
    const existing = await db.query(
      `select 1 from gc_gmail_admission_markers where org_id = $1 and binding_id = $2 and message_key = $3`,
      scope,
    );
    if (existing.rowCount) continue;
    let decision: Decision;
    if (excludedLabel(item, policy)) {
      decision = { tier: "exclude", reason: "excluded_label" };
    } else {
      try {
        decision = route(item, await source.getHeaders(item.messageId), policy);
      } catch {
        throw new Error("Gmail admission metadata unavailable");
      }
    }
    decisions.set(key, { messageId: item.messageId, decision });
  }
  if (!decisions.size) return [];
  const markers = [...decisions].map(([message_key, { messageId, decision }]) => ({
    message_key,
    review_message_id: decision.tier === "ambiguous" || decision.tier === "candidate" ? messageId : null,
    reason: decision.reason,
    retention_minutes: decision.tier === "ambiguous" || decision.tier === "candidate"
      ? options.retentionMinutes : dedupMinutes,
  }));
  const claim = await db.query<{ message_key: string }>(
    `insert into gc_gmail_admission_markers (org_id, binding_id, message_key, review_message_id, reason, expires_at)
     select $1, $2, message_key, review_message_id, reason, now() + retention_minutes * interval '1 minute'
     from jsonb_to_recordset($3::jsonb) as rows(message_key text, review_message_id text, reason text, retention_minutes int)
     order by message_key
     on conflict do nothing returning message_key`,
    [binding.orgId, binding.bindingId, JSON.stringify(markers)],
  );
  const claimed = new Set(claim.rows.map(({ message_key }) => message_key));
  const results: Result[] = [];
  let excerpts = 0;
  for (const [key, result] of decisions) {
    if (!claimed.has(key)) continue;
    const { decision, messageId } = result;
    if (decision.tier === "candidate" && options.allowCandidateExcerpts &&
        source.getCandidateExcerpt && excerpts < excerptCountLimit) {
      excerpts++;
      try {
        const excerpt = await source.getCandidateExcerpt(messageId, excerptLimit);
        if (excerpt.byteLength <= excerptLimit) result.excerpt = excerpt;
        else result.excerptUnavailable = true;
      } catch {
        result.excerptUnavailable = true;
      }
    }
    results.push(result);
  }
  return results;
}
