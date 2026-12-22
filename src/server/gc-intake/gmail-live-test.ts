import { createHash, randomUUID } from "node:crypto";
import { isMailboxBusy } from "./mailbox-busy";
import type pg from "pg";
import { z } from "zod";
import type { Actor } from "../actor";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import type { GmailBinding, GmailHeaderPage, GmailOperator } from "../mail/gmail-readonly";
import { readArtifactOriginal } from "../artifacts/service";
import type { ObjectStore } from "../storage/object-store";
import { buildMessage, documentContentType, type OutboundAttachment } from "./inquiry-mime";
import { canonicalHash } from "../sourcing/canonical";
import { readBodyPackageTable } from "./body-packages";
import { admissionHeaders, type AdmissionPolicy } from "./gmail-admission";
import { openGmailCandidateTextReview, type GmailCandidateTextSource } from "./gmail-candidate-text";
import type { GmailReadOnlyConnector } from "../mail/gmail-readonly";
import type { GmailReadOnlyPilot } from "./gmail-readonly-pilot";
import { interpretationDiagnostic, interpretGmailText, type AnthropicMessages } from "./model-interpretation";
import { isPackageCode } from "./proposal";
import { returnByDate } from "./reply-clock";
import { approvedRecipient, contactForPackage, replySenderMatches, type TradeDirectoryContact } from "./trade-directory";

/**
 * The parts of the mailbox a live step uses. The connected pilot is one implementation; the offline
 * fixture transport the browser run and the tests use is another, so a screen can be exercised
 * end to end without a provider call.
 */
export type LiveConnector = Pick<GmailReadOnlyConnector,
  "inspectTestMessage" | "readTestText" | "listTestAttachments" | "readTestAttachment" | "sendTestMime">;
export type LiveMailbox = {
  pollRetained: GmailReadOnlyPilot["pollRetained"];
  liveTest<T>(run: (connector: LiveConnector) => Promise<T>): Promise<T>;
};

export type LiveContext = {
  db: pg.Pool;
  pilot: LiveMailbox;
  operator: GmailOperator;
  binding: GmailBinding;
  actor: Actor;
  policy: AdmissionPolicy;
  ready: () => Promise<void>;
  /** The approved trade directory from the protected policy; every inquiry recipient comes from it. */
  directory: TradeDirectoryContact[];
  /** Why the directory could not be read, when it could not; a send then refuses rather than guesses. */
  directoryError?: string | null;
  /**
   * Why the inbox has no project rule to recognise project mail by (a missing or unreadable protected
   * policy), so the page can say that instead of showing an empty inbox as a quiet mailbox.
   */
  policyError?: string | null;
  /** Reading the message's attachment parts needs its own gate, on top of the read and model gates. */
  attachments?: boolean;
  /** Reading those attachments as documents is a further gate of its own. */
  documents?: boolean;
  /** Why the document reader is off, when it is; the screen says one line and the log keeps this. */
  documentsReason?: string;
  /** Originating file storage, needed only when an approved inquiry carries authorized documents. */
  store?: ObjectStore;
};
type ModelOptions = { enabled: true; provider: AnthropicMessages };
type Proposal = Awaited<ReturnType<typeof interpretGmailText>>;
type Register = {
  messageId: string; threadId: string; correlatedTo: string;
  /** The sender header the reply actually carried, kept beside the contact it is attributed to. */
  from?: string;
  counterparty?: LiveCounterparty | null;
  attestation: { counterpartSentMessageId: string; bodySha256: string; attestedBy: string };
  proposal: Proposal;
};

/** The approved directory contact an inquiry is addressed to; part of the approved digest. */
export interface LiveCounterparty {
  id: string;
  trade: string;
  company: string;
  address: string;
}

/**
 * Where an inquiry's package and scope came from. The message path reads the body's package table; the
 * document path reads the project's own register, with the cited lines and the documents it may attach.
 */
export type LiveInquirySource =
  | { kind: "message"; messageId: string; proposalSha256: string }
  | { kind: "documents"; projectId: string; packageCode: string; planSha256: string; documents: string[] };

/** One authorized document an approved inquiry carries; its bytes are verified against this pin. */
export interface LiveInquiryAttachment {
  documentId: string;
  artifactId: string;
  filename: string;
  contentType: string;
  sha256: string;
  byteSize: number;
}

export interface LiveInquiryEnvelope {
  purpose: "pier_gmail_test_inquiry";
  from: string;
  to: string;
  subject: string;
  bodyText: string;
  /** ISO calendar date the counterpart is asked to reply by; part of the approved digest. */
  returnBy: string;
  rfcMessageId: string;
  projectId: string;
  /** The one package this inquiry asks about, with the scope line the message states for it. */
  package: { code: string; scope: string; needByWeek: number | null };
  counterparty: LiveCounterparty;
  source: LiveInquirySource;
  /** The exact documents this inquiry carries; absent means a text-only inquiry. */
  attachments?: LiveInquiryAttachment[];
  /** How far the design had developed when the inquiry was drafted, for the review. */
  readiness?: string | null;
}

interface InquiryRow {
  id: string;
  project_id: string;
  envelope: LiveInquiryEnvelope;
  envelope_sha256: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain";
  attempt_id: string | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  rfc_message_id: string | null;
  register: Register | null;
  register_sha256: string | null;
  register_reviewed_by: string | null;
  expires_at: Date;
}

const blockedLabels = ["SENT", "SPAM", "TRASH", "DRAFT"];
const ascii = /^[\x20-\x7e]+$/;
const recipientSchema = z.string().trim().toLowerCase().max(254).pipe(z.email()).refine((value) => ascii.test(value));
const digest = /^[0-9a-f]{64}$/;
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;
const bodySha256 = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const header = (selected: GmailHeaderPage[number], name: string) =>
  selected.headers.filter((item) => item.name.toLowerCase() === name.toLowerCase()).map(({ value }) => value.trim());

async function retainedPointer(ctx: LiveContext, messageId: string) {
  const { rows } = await ctx.db.query<{ recorded_at: string; expires_at: string }>(
    `with item as materialized (
       select i.recorded_at, i.expires_at from gc_gmail_pilot_items i
        where (i.org_id,i.binding_id,i.message_key,i.review_message_id) = ($1,$2,$3,$4)
          and i.disposition in ('candidate','ambiguous')
        for share of i nowait
     ), lease as materialized (
       select h.healthy_at from gc_gmail_retention_health h where exists (select 1 from item) for share of h nowait
     ), locked_state as materialized (
       select item.recorded_at, item.expires_at, lease.healthy_at, least(
         (select min(expires_at) from gc_gmail_pilot_items),
         (select min(expires_at) from gc_gmail_admission_markers),
         (select min(expires_at) from gc_gmail_test_inquiries)) as earliest
       from item cross join lease
     ), checked as materialized (select *, clock_timestamp() as at from locked_state)
     select recorded_at::text, expires_at::text from checked
      where expires_at > at and healthy_at > at - interval '90 seconds' and earliest > at`,
    [...scope(ctx), gmailPilotMessageKey(messageId), messageId],
  );
  if (rows.length !== 1) throw new Error("Gmail message is not retained for review");
  return rows[0]!;
}

async function retainedPointerRecheck(ctx: LiveContext, messageId: string) {
  const original = await retainedPointer(ctx, messageId);
  const recheck = async () => {
    const current = await retainedPointer(ctx, messageId);
    if (current.recorded_at !== original.recorded_at || current.expires_at !== original.expires_at) {
      throw new Error("Gmail retained message changed");
    }
  };
  return Object.assign(recheck, { original });
}

async function loadInquiry(ctx: LiveContext, id: string, db: pg.Pool | pg.PoolClient = ctx.db, lock = false) {
  const { rows } = await db.query<InquiryRow>(
    `select id, project_id, envelope, envelope_sha256, status, attempt_id, provider_message_id, provider_thread_id,
            rfc_message_id, register, register_sha256, register_reviewed_by, expires_at
       from gc_gmail_test_inquiries
      where id = $1 and (org_id,binding_id) = ($2,$3) and expires_at > clock_timestamp()${lock ? " for update" : ""}`,
    [z.uuid().parse(id), ...scope(ctx)],
  );
  const row = rows[0];
  if (!row) throw new Error("Gmail test inquiry unavailable");
  return row;
}

/**
 * Draft one package's inquiry for one directory contact. The package and its scope come from the
 * message's own body table, not from the model, and the recipient is the contact's approved
 * address; the job reference must still be one the project policy names.
 */
function draftEnvelope(ctx: LiveContext, proposal: Proposal, target: { projectId: string; messageId: string;
  packageCode: string; contactId: string; body: string }) {
  const project = ctx.policy.projects.find((item) => item.projectId === target.projectId);
  const resolved = (field: string) => {
    const fact = proposal.facts.find((item) => item.field === field);
    return fact?.state === "provisional" ? String(fact.evidence[0]!.value) : "";
  };
  const jobId = resolved("job_reference");
  if (!project || !project.jobIds.some((id) => id.toLowerCase() === jobId.toLowerCase()) || !ascii.test(jobId)) {
    throw new Error("Proposal does not confirm the project job reference");
  }
  const contact = contactForPackage(ctx.directory, target.packageCode, target.contactId);
  const table = readBodyPackageTable(target.body);
  if (table.state !== "found") throw new Error(`No package can be pinned for this inquiry: ${table.reason}`);
  const row = table.packages.find((item) => item.code === target.packageCode);
  if (!row) throw new Error(`The message body does not name package ${target.packageCode}`);
  if (!row.scope) throw new Error(`The message body gives package ${target.packageCode} no scope line`);
  const to = recipientSchema.parse(contact.address);
  if (to === ctx.binding.email.trim().toLowerCase()) throw new Error("Inquiry recipient must differ from the mailbox");
  const returnBy = returnByDate(new Date());
  return {
    purpose: "pier_gmail_test_inquiry",
    from: ctx.binding.email.trim().toLowerCase(),
    to,
    subject: `Pier test inquiry ${jobId} ${target.packageCode}: lead time and indicative price`.slice(0, 180),
    bodyText: [
      "Pier test inquiry with fictional project data only. This is not an RFQ, order or authorization to proceed.",
      "",
      `Job reference: ${jobId}`,
      `Package: ${target.packageCode}`,
      `Scope requested: ${row.scope}`,
      "",
      `Please reply in this thread by ${returnBy}, or say if you cannot, with one line for each item:`,
      "Lead weeks: <number>",
      "Lead basis: <what starts the lead time>",
      "Certainty: estimate or commitment",
      "Exclusions: <text>",
      "Price (optional, indicative only): <amount> <currency> <per what>",
    ].join("\r\n"),
    returnBy,
    rfcMessageId: `<pier-test-${randomUUID()}@pier.local>`,
    projectId: target.projectId,
    package: { code: row.code, scope: row.scope, needByWeek: row.needByWeek },
    counterparty: { id: contact.id, trade: contact.trade, company: contact.company, address: to },
    source: { kind: "message", messageId: target.messageId, proposalSha256: canonicalHash(proposal) },
  } satisfies LiveInquiryEnvelope;
}

export async function inspectLiveMessage(ctx: LiveContext, messageId: string) {
  return ctx.pilot.liveTest(async (connector) => {
    const recheck = await retainedPointerRecheck(ctx, messageId);
    const selected = await connector.inspectTestMessage(ctx.operator, messageId, ctx.ready);
    const text = await connector.readTestText(ctx.operator, selected, ctx.ready, recheck);
    await recheck();
    return {
      bindingId: ctx.binding.bindingId, messageId, threadId: selected.threadId,
      from: header(selected, "From"), subject: header(selected, "Subject"), rfcMessageId: header(selected, "Message-ID"),
      bodySha256: bodySha256(text), text,
    };
  });
}

async function step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && !("diagnostic" in error)) Object.assign(error, { diagnostic: `${name}: ${interpretationDiagnostic(error)}` });
    throw error;
  }
}

/**
 * Propose one inquiry for one package and one approved directory contact. There is deliberately no
 * recipient argument: the contact id resolves through the directory, so a free-form address cannot
 * become a counterparty.
 */
export async function proposeLiveInquiry(
  ctx: LiveContext, target: { messageId: string; projectId: string; packageCode: string;
    contactId: string; bodySha256: string },
  model: ModelOptions,
) {
  const attested = z.string().regex(digest).parse(target.bodySha256);
  const packageCode = z.string().trim().min(1).max(64).refine(isPackageCode).parse(target.packageCode);
  const contact = contactForPackage(ctx.directory, packageCode, z.string().trim().min(1).max(64).parse(target.contactId));
  const key = gmailPilotMessageKey(target.messageId);
  const existing = await ctx.db.query(
    `select 1 from gc_gmail_test_inquiries
      where (org_id,binding_id,source_message_key) = ($1,$2,$3) and package_code = $4 and contact_id = $5`,
    [...scope(ctx), key, packageCode, contact.id]);
  if (existing.rowCount) {
    throw new Error(`A test inquiry already exists for this message, package ${packageCode} and ${contact.id}`);
  }
  let body = "";
  const proposal = await step("candidate_or_model", () => ctx.pilot.liveTest(async (connector) => {
    let selected: GmailHeaderPage[number] | undefined;
    const source: GmailCandidateTextSource = {
      kind: "gmail-candidate-text",
      async metadata(request) {
        selected = await connector.inspectTestMessage(ctx.operator, request.messageId, ctx.ready);
        return selected;
      },
      async plainText(_request, recheck) {
        if (!selected) throw new Error("Gmail metadata missing");
        const bytes = Buffer.from(await connector.readTestText(ctx.operator, selected, ctx.ready, recheck), "utf8");
        return { id: selected.messageId, threadId: selected.threadId, labelIds: selected.labelIds,
          payload: { mimeType: "text/plain", body: { size: bytes.length, data: bytes.toString("base64url") } } };
      },
    };
    const { text, recheck } = await openGmailCandidateTextReview(ctx.db, ctx.binding, ctx.actor.userId,
      { projectId: target.projectId, messageId: target.messageId }, ctx.policy, { enabled: true, source });
    if (bodySha256(text) !== attested) throw new Error("Attestation does not match the message body");
    body = text;
    return interpretGmailText(ctx.actor, "project", { messageId: target.messageId, text }, model, recheck);
  }));
  const envelope = await step("envelope", () => draftEnvelope(ctx, proposal, { ...target, packageCode, contactId: contact.id, body }));
  const sha256 = canonicalHash(envelope);
  await step("retention", () => requireGmailRetentionHealthy(ctx.db));
  const { rows } = await step("insert", () => ctx.db.query<{ id: string }>(
    `insert into gc_gmail_test_inquiries
       (org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now() + interval '168 hours') returning id`,
    [...scope(ctx), target.projectId, key, packageCode, contact.id, proposal, envelope, sha256],
  ));
  return { id: rows[0]!.id, proposal, envelope, sha256 };
}

export async function approveLiveInquiry(ctx: LiveContext, id: string, sha256: string) {
  await requireGmailRetentionHealthy(ctx.db);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'approved', approved_by = $5, approved_at = clock_timestamp()
      where id = $1 and (org_id,binding_id) = ($2,$3) and envelope_sha256 = $4 and status = 'draft'
        and expires_at > clock_timestamp() + interval '10 minutes'`,
    [z.uuid().parse(id), ...scope(ctx), z.string().regex(digest).parse(sha256), ctx.actor.userId],
  );
  if (rowCount !== 1) throw new Error("Inquiry draft is not approvable with that exact digest");
}

/**
 * The approved message, with the authorized documents it pins. A document whose stored bytes no longer
 * match its approved digest is refused rather than sent: the counterpart would otherwise receive a
 * file the operator never reviewed.
 */
async function buildInquiryMime(ctx: LiveContext, envelope: LiveInquiryEnvelope) {
  const pinned = envelope.attachments ?? [];
  const attachments: OutboundAttachment[] = [];
  for (const attachment of pinned) {
    if (!ctx.store) throw new Error("The attached documents cannot be read, so nothing was sent");
    const { meta, bytes } = await readArtifactOriginal(ctx.store, ctx.actor, attachment.artifactId);
    if (meta.sha256 !== attachment.sha256 || meta.originalFilename !== attachment.filename
      || bytes.length !== attachment.byteSize) {
      throw new Error("An attached document changed after approval, so nothing was sent");
    }
    attachments.push({ filename: attachment.filename,
      contentType: documentContentType(attachment.filename, attachment.contentType, bytes),
      sha256: attachment.sha256, bytes });
  }
  return buildMessage({ from: envelope.from, to: envelope.to, subject: envelope.subject,
    rfcMessageId: envelope.rfcMessageId, bodyText: envelope.bodyText, attachments });
}

async function readBack(ctx: LiveContext, row: Pick<InquiryRow, "id" | "attempt_id" | "provider_message_id" | "provider_thread_id">) {
  const copy = await ctx.pilot.liveTest((connector) => connector.inspectTestMessage(ctx.operator, row.provider_message_id!, ctx.ready));
  const values = header(copy, "Message-ID");
  if (copy.threadId !== row.provider_thread_id || !copy.labelIds.includes("SENT") || values.length !== 1 ||
      !/^<[^<>\s]{1,500}>$/.test(values[0]!)) {
    throw new Error("Inquiry Sent copy did not confirm one Message-ID");
  }
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set rfc_message_id = $3
      where id = $1 and attempt_id = $2 and status = 'provider_accepted' and rfc_message_id is null`,
    [row.id, row.attempt_id, values[0]],
  );
  if (rowCount !== 1) throw new Error("Inquiry Sent copy was not recorded");
  return values[0]!;
}

/**
 * Send one approved inquiry, only to the exact allowlisted address of the approved directory
 * contact it was drafted for. The allowlist is the directory's approved addresses; an envelope
 * whose recipient is not on it is refused before any provider call.
 */
export async function sendLiveInquiry(ctx: LiveContext, id: string, allowlist: readonly string[]) {
  const current = await loadInquiry(ctx, id);
  const allowed = approvedRecipient(allowlist, current.envelope.to);
  if (!allowed || current.envelope.counterparty?.address !== allowed || !current.envelope.counterparty.id) {
    throw new Error("Inquiry is not an approved exact send for the allowed recipient");
  }
  if (current.status === "provider_accepted" && !current.rfc_message_id) {
    const rfcMessageId = await readBack(ctx, current);
    return { providerMessageId: current.provider_message_id, threadId: current.provider_thread_id, rfcMessageId };
  }
  // The message is built before the attempt is claimed: a document that no longer matches its
  // approved digest stops here, where nothing has been marked as sending yet.
  const raw = await buildInquiryMime(ctx, current.envelope);
  // The one thing the send submits is that already-built message, and only while the envelope it was
  // built from is still the approved one.
  const mime = (envelope: LiveInquiryEnvelope) => {
    if (canonicalHash(envelope) !== canonicalHash(current.envelope)) {
      throw new Error("The inquiry changed after its message was built");
    }
    return raw;
  };
  const attempt = randomUUID();
  const client = await ctx.db.connect();
  let row: InquiryRow;
  try {
    await client.query("begin");
    await client.query("set local synchronous_commit = on");
    row = await loadInquiry(ctx, id, client, true);
    if (row.status !== "approved" || row.attempt_id || canonicalHash(row.envelope) !== row.envelope_sha256 ||
        row.envelope.to !== allowed || row.envelope.from !== ctx.binding.email.trim().toLowerCase() ||
        row.expires_at.getTime() < Date.now() + 10 * 60_000) {
      throw new Error("Inquiry is not an approved exact send for the allowed recipient");
    }
    await client.query("update gc_gmail_test_inquiries set status = 'sending', attempt_id = $2 where id = $1", [row.id, attempt]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const envelope = row.envelope;
  const dispatchable = async () => {
    const { rowCount } = await ctx.db.query(
      `select 1 from gc_gmail_test_inquiries i
        where i.id = $1 and (i.org_id,i.binding_id) = ($2,$3) and i.status = 'sending' and i.attempt_id = $4
          and i.envelope_sha256 = $5 and i.envelope->>'to' = $6 and i.approved_at is not null
          and i.expires_at > clock_timestamp() + interval '5 minutes'
          and exists (select 1 from gc_gmail_retention_health h where h.healthy_at > clock_timestamp() - interval '90 seconds')`,
      [row.id, ...scope(ctx), attempt, row.envelope_sha256, allowed],
    );
    if (rowCount !== 1) throw new Error("Inquiry attempt is no longer dispatchable");
  };
  let sent: { id: string; threadId: string };
  try {
    sent = await ctx.pilot.liveTest((connector) => connector.sendTestMime(ctx.operator, mime(envelope), ctx.ready, dispatchable));
  } catch (error) {
    if (error instanceof Error && error.message === "Gmail send not submitted") {
      await ctx.db.query(
        "update gc_gmail_test_inquiries set status = 'approved', attempt_id = null where id = $1 and attempt_id = $2 and status = 'sending'",
        [row.id, attempt]);
      throw new Error("Inquiry send not submitted; nothing was sent. Fix the gate and run send again.");
    }
    if (isMailboxBusy(error)) {
      // The lock was never taken, so the message was never handed to Gmail: the claim is released and the
      // send can be asked for again. Any other failure may have reached Gmail and stays uncertain.
      await ctx.db.query(
        "update gc_gmail_test_inquiries set status = 'approved', attempt_id = null where id = $1 and attempt_id = $2 and status = 'sending'",
        [row.id, attempt]);
      throw error;
    }
    await ctx.db.query("update gc_gmail_test_inquiries set status = 'uncertain' where id = $1 and attempt_id = $2", [row.id, attempt]);
    throw new Error("Gmail send outcome is uncertain. Do not resend; check Sent mail.");
  }
  const accepted = await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'provider_accepted', provider_message_id = $3, provider_thread_id = $4
      where id = $1 and attempt_id = $2 and status = 'sending'`, [row.id, attempt, sent.id, sent.threadId],
  ).catch(() => ({ rowCount: 0 }));
  if (accepted.rowCount !== 1) {
    throw new Error("Gmail send outcome is uncertain: Gmail accepted it but Pier did not record it. Do not resend; check Sent mail.");
  }
  let rfcMessageId: string | null = null;
  try {
    rfcMessageId = await readBack(ctx, { id: row.id, attempt_id: attempt, provider_message_id: sent.id, provider_thread_id: sent.threadId });
  } catch {
    rfcMessageId = null;
  }
  return { providerMessageId: sent.id, threadId: sent.threadId, rfcMessageId };
}

export async function recordLiveReply(
  ctx: LiveContext, id: string, messageId: string,
  attestation: { counterpartSentMessageId: string; bodySha256: string }, model: ModelOptions,
) {
  const attestedBody = z.string().regex(digest).parse(attestation.bodySha256);
  const attestedId = z.string().regex(/^<[^<>\s]{1,500}>$/).parse(attestation.counterpartSentMessageId.trim());
  let row = await loadInquiry(ctx, id);
  if (row.status === "provider_accepted" && !row.rfc_message_id && row.provider_message_id) {
    await readBack(ctx, row);
    row = await loadInquiry(ctx, id);
  }
  if (row.status !== "provider_accepted" || row.register || !row.rfc_message_id || !row.provider_thread_id) {
    throw new Error("Inquiry is not awaiting a correlated reply");
  }
  const rfc = row.rfc_message_id;
  const register = await ctx.pilot.liveTest(async (connector) => {
    const recheck = await retainedPointerRecheck(ctx, messageId);
    const selected = await connector.inspectTestMessage(ctx.operator, messageId, ctx.ready);
    const headers = admissionHeaders(selected);
    const replyIds = header(selected, "Message-ID");
    const reason = headers.invalid ? "invalid_metadata"
      : selected.threadId !== row.provider_thread_id ? "thread_mismatch"
        : !replySenderMatches(row.envelope.to, headers.from) ? "sender_mismatch"
          : headers.to.length !== 1 || headers.to[0]!.toLowerCase() !== row.envelope.from ? "recipient_mismatch"
            : headers.inReplyTo !== rfc || !headers.references?.includes(rfc) ? "reference_mismatch"
              : selected.labelIds.some((label) => blockedLabels.includes(label)) ? "excluded_label"
                : replyIds.length !== 1 || replyIds[0] !== attestedId ? "counterpart_unattested" : null;
    if (reason) throw new Error(`Reply quarantined: ${reason}`);
    await recheck();
    const text = await connector.readTestText(ctx.operator, selected, ctx.ready, recheck);
    if (bodySha256(text) !== attestedBody) throw new Error("Reply quarantined: counterpart_unattested");
    const proposal = await interpretGmailText(ctx.actor, "reply", { messageId, text }, model,
      recheck);
    if (!proposal.facts.length) throw new Error("Reply has no source-backed facts");
    return {
      messageId, threadId: selected.threadId, correlatedTo: rfc,
      // Who actually answered, and the contact the thread attributes it to. A plus-addressed contact
      // may answer from its base mailbox, so the sender is kept beside the contact it stands for.
      from: headers.from, counterparty: row.envelope.counterparty ?? null,
      attestation: { counterpartSentMessageId: attestedId, bodySha256: attestedBody, attestedBy: ctx.actor.userId },
      proposal,
    } satisfies Register;
  });
  const sha256 = canonicalHash(register);
  const { rowCount } = await ctx.db.query(
    `with item as materialized (
       select i.expires_at from gc_gmail_pilot_items i
        where (i.org_id,i.binding_id,i.message_key,i.review_message_id) = ($2,$3,$6,$7)
          and i.disposition in ('candidate','ambiguous')
        for share of i nowait
     ), lease as materialized (
       select h.healthy_at from gc_gmail_retention_health h where exists (select 1 from item) for share of h nowait
     ), checked as materialized (
       select item.expires_at, lease.healthy_at, clock_timestamp() as at, least(
         (select min(expires_at) from gc_gmail_pilot_items),
         (select min(expires_at) from gc_gmail_admission_markers),
         (select min(expires_at) from gc_gmail_test_inquiries)) as earliest
       from item cross join lease
     )
     update gc_gmail_test_inquiries q set register = $4, register_sha256 = $5, reply_message_key = $6
       from checked
      where q.id = $1 and (q.org_id,q.binding_id) = ($2,$3) and q.status = 'provider_accepted' and q.register is null
        and q.expires_at > checked.at and checked.expires_at > checked.at
        and checked.healthy_at > checked.at - interval '90 seconds' and checked.earliest > checked.at`,
    [row.id, ...scope(ctx), register, sha256, gmailPilotMessageKey(messageId), messageId],
  ).catch(() => ({ rowCount: 0 }));
  if (rowCount !== 1) throw new Error("Register was not updated");
  return { register, sha256, reviewed: false };
}

/**
 * What reviewing a reply does to one fact. A stated value becomes provisional. A value the trade stated
 * with a condition the model marked "uncertain" is the same kind of fact, one that still has to be read
 * with its condition: it is provisional too, marked conditional, and its condition stays on record. Left
 * "uncertain" it would be ignored by every later step: no lead time shown, no forecast moved. An
 * uncertain fact with no value, no condition or two different values is left as it is, and so is a
 * certainty of "commitment" the model itself was unsure of: a conditional figure is never promoted into a
 * commitment.
 */
export function reviewedFact<T extends { field?: string; state: string; qualification?: string; evidence: { value?: string | number }[] }>(
  fact: T, userId: string) {
  if (fact.state === "unresolved") return { ...fact, state: "provisional" as const, reviewedBy: userId };
  const values = new Set(fact.evidence.map((item) => item.value));
  if (fact.state === "uncertain" && fact.qualification && fact.evidence.length > 0 && values.size === 1
      && !values.has(undefined) && !(fact.field === "certainty" && values.has("commitment"))) {
    return { ...fact, state: "provisional" as const, conditional: true as const, reviewedBy: userId };
  }
  return fact;
}

export async function reviewLiveRegister(ctx: LiveContext, id: string, sha256: string) {
  const row = await loadInquiry(ctx, id);
  if (!row.register || row.register_reviewed_by || row.register_sha256 !== z.string().regex(digest).parse(sha256) ||
      canonicalHash(row.register) !== sha256) {
    throw new Error("Register is not reviewable with that exact digest");
  }
  const reviewed = {
    ...row.register,
    proposal: { ...row.register.proposal, facts: row.register.proposal.facts.map((fact) =>
      reviewedFact(fact, ctx.actor.userId)) },
  };
  await requireGmailRetentionHealthy(ctx.db);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set register = $5, register_sha256 = $6, register_reviewed_by = $7,
            register_reviewed_at = clock_timestamp()
      where id = $1 and (org_id,binding_id) = ($2,$3) and register_sha256 = $4 and register_reviewed_by is null
        and expires_at > clock_timestamp()`,
    [row.id, ...scope(ctx), sha256, reviewed, canonicalHash(reviewed), ctx.actor.userId],
  );
  if (rowCount !== 1) throw new Error("Register review was not recorded");
  return reviewed;
}

function requireLiveAdmin(ctx: LiveContext) {
  if (ctx.actor.role !== "admin" || ctx.actor.orgId !== ctx.binding.orgId || ctx.actor.userId !== ctx.operator.userId) {
    throw new Error("Live follow-up requires the authorized administrator");
  }
}

interface FollowupReplyTarget {
  id: string; inquiry_id: string; envelope: { from: string; to: string; source: { threadId: string } };
  envelope_sha256: string; provider_thread_id: string; rfc_message_id: string; inquiry_rfc_message_id: string;
}

async function followupReplyTarget(ctx: LiveContext, id: string) {
  const { rows } = await ctx.db.query<FollowupReplyTarget>(
    `select f.id, f.inquiry_id, f.envelope, f.envelope_sha256, f.provider_thread_id, f.rfc_message_id,
            i.rfc_message_id as inquiry_rfc_message_id
       from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and f.status = 'provider_accepted'
        and f.rfc_message_id is not null and i.rfc_message_id is not null and f.provider_thread_id = i.provider_thread_id
        and i.expires_at > clock_timestamp() + interval '10 minutes'
        and not exists (select 1 from gc_gmail_followup_replies r where r.followup_id = f.id)`,
    [z.uuid().parse(id), ...scope(ctx)]);
  const row = rows[0];
  if (!row || canonicalHash(row.envelope) !== row.envelope_sha256 || row.envelope.source.threadId !== row.provider_thread_id ||
      row.envelope.from !== ctx.binding.email.trim().toLowerCase()) {
    throw new Error("Follow-up is not awaiting a correlated reply");
  }
  return row;
}

export async function recordLiveFollowupReply(
  ctx: LiveContext, followupId: string, messageId: string,
  attestation: { counterpartSentMessageId: string; bodySha256: string }, model: ModelOptions,
) {
  requireLiveAdmin(ctx);
  const attestedBody = z.string().regex(digest).parse(attestation.bodySha256);
  const attestedId = z.string().regex(/^<[^<>\s]{1,500}>$/).parse(attestation.counterpartSentMessageId.trim());
  const row = await followupReplyTarget(ctx, followupId);
  const { reply, retention } = await ctx.pilot.liveTest(async (connector) => {
    const recheck = await retainedPointerRecheck(ctx, messageId);
    const selected = await connector.inspectTestMessage(ctx.operator, messageId, ctx.ready);
    const headers = admissionHeaders(selected);
    const replyIds = header(selected, "Message-ID");
    const reason = headers.invalid ? "invalid_metadata"
      : selected.threadId !== row.provider_thread_id ? "thread_mismatch"
        : !replySenderMatches(row.envelope.to, headers.from) ? "sender_mismatch"
          : headers.to.length !== 1 || headers.to[0]!.toLowerCase() !== row.envelope.from ? "recipient_mismatch"
            : headers.inReplyTo !== row.rfc_message_id || !headers.references?.includes(row.rfc_message_id) ||
              headers.references.some((ref) => ref !== row.rfc_message_id && ref !== row.inquiry_rfc_message_id) ? "reference_mismatch"
              : selected.labelIds.some((label) => blockedLabels.includes(label)) ? "excluded_label"
                : replyIds.length !== 1 || replyIds[0] !== attestedId ? "counterpart_unattested" : null;
    if (reason) throw new Error(`Reply quarantined: ${reason}`);
    await recheck();
    const text = await connector.readTestText(ctx.operator, selected, ctx.ready, recheck);
    if (bodySha256(text) !== attestedBody) throw new Error("Reply quarantined: counterpart_unattested");
    const proposal = await interpretGmailText(ctx.actor, "reply", { messageId, text }, model, async () => {
      await recheck();
      const current = await followupReplyTarget(ctx, row.id);
      if (current.envelope_sha256 !== row.envelope_sha256 || current.provider_thread_id !== row.provider_thread_id ||
          current.rfc_message_id !== row.rfc_message_id || current.inquiry_rfc_message_id !== row.inquiry_rfc_message_id) {
        throw new Error("Follow-up reply target changed");
      }
    }, "followup");
    if (!proposal.facts.some((fact) => ["lead_weeks", "lead_basis", "certainty", "exclusions",
      "supplier_schedule_assertion", "supplier_capacity_assertion"].includes(fact.field) &&
        fact.state !== "unknown" && fact.evidence.length > 0)) {
      throw Object.assign(new Error("Reply has no cited decision evidence"),
        { diagnostic: "substantive_evidence: no cited decision evidence" });
    }
    const reply = { messageId, threadId: selected.threadId, correlatedTo: row.rfc_message_id,
      attestation: { counterpartSentMessageId: attestedId, bodySha256: attestedBody, attestedBy: ctx.actor.userId }, proposal } satisfies Register;
    return { reply, retention: recheck.original };
  });
  const sha256 = canonicalHash(reply);
  const { rowCount } = await ctx.db.query(
    `with target as materialized (
       select f.id, i.expires_at from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
        where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and f.status = 'provider_accepted'
          and f.envelope_sha256 = $4 and f.provider_thread_id = $5 and f.provider_thread_id = i.provider_thread_id
          and f.rfc_message_id = $6 and i.rfc_message_id = $11 for share of f, i nowait
     ), item as materialized (
       select p.expires_at from gc_gmail_pilot_items p
        where (p.org_id,p.binding_id,p.message_key,p.review_message_id) = ($2,$3,$7,$8)
          and p.disposition in ('candidate','ambiguous') and p.recorded_at = $12::timestamptz and p.expires_at = $13::timestamptz
        for share of p nowait
     ), lease as materialized (
       select h.healthy_at from gc_gmail_retention_health h where exists (select 1 from item) for share of h nowait
     ), checked as materialized (
       select target.id, target.expires_at as inquiry_expires, item.expires_at as item_expires, lease.healthy_at,
         clock_timestamp() as at, least((select min(expires_at) from gc_gmail_pilot_items),
           (select min(expires_at) from gc_gmail_admission_markers),
           (select min(expires_at) from gc_gmail_test_inquiries)) as earliest
       from target cross join item cross join lease
     )
     insert into gc_gmail_followup_replies (followup_id,message_key,reply,reply_sha256)
       select id,$7,$9,$10 from checked where inquiry_expires > at and item_expires > at
         and healthy_at > at - interval '90 seconds' and earliest > at
       on conflict (followup_id) do nothing`,
    [row.id, ...scope(ctx), row.envelope_sha256, row.provider_thread_id, row.rfc_message_id,
      gmailPilotMessageKey(messageId), messageId, reply, sha256, row.inquiry_rfc_message_id, retention.recorded_at, retention.expires_at]);
  if (rowCount !== 1) throw new Error("Follow-up reply was not recorded");
  return { reply, sha256, reviewed: false };
}

export async function reviewLiveFollowupReply(ctx: LiveContext, followupId: string, sha256: string) {
  requireLiveAdmin(ctx);
  const parsed = z.string().regex(digest).parse(sha256);
  await requireGmailRetentionHealthy(ctx.db);
  const { rows } = await ctx.db.query<{ id: string; reply: Register; reply_sha256: string }>(
    `select r.id, r.reply, r.reply_sha256 from gc_gmail_followup_replies r
      join gc_gmail_test_followups f on f.id = r.followup_id join gc_gmail_test_inquiries i on i.id = f.inquiry_id
     where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and i.expires_at > clock_timestamp() + interval '10 minutes'`,
    [z.uuid().parse(followupId), ...scope(ctx)]);
  const row = rows[0];
  if (!row || row.reply_sha256 !== parsed || canonicalHash(row.reply) !== parsed) {
    throw new Error("Follow-up reply is not reviewable with that exact digest");
  }
  const reviewed = { ...row.reply, proposal: { ...row.reply.proposal, facts: row.reply.proposal.facts.map((fact) =>
    reviewedFact(fact, ctx.actor.userId)) } };
  const reviewedSha256 = canonicalHash(reviewed);
  const { rowCount } = await ctx.db.query(
    `insert into gc_gmail_followup_reviews (reply_id,reviewed_register,reviewed_sha256,reviewed_by)
     select r.id,$5,$6,$7 from gc_gmail_followup_replies r join gc_gmail_test_followups f on f.id = r.followup_id
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and r.reply_sha256 = $4
        and i.expires_at > clock_timestamp() + interval '10 minutes'
        and exists (select 1 from gc_gmail_retention_health h where h.healthy_at > clock_timestamp() - interval '90 seconds')
     on conflict (reply_id) do nothing`,
    [followupId, ...scope(ctx), parsed, reviewed, reviewedSha256, ctx.actor.userId]);
  if (rowCount !== 1) throw new Error("Follow-up reply review was not recorded");
  return { reviewed, sha256: reviewedSha256 };
}

export async function showLiveInquiry(ctx: LiveContext, id: string) {
  const row = await loadInquiry(ctx, id);
  return { id: row.id, status: row.status, envelope: row.envelope, sha256: row.envelope_sha256,
    sent: row.provider_message_id ? { threadId: row.provider_thread_id, rfcMessageId: row.rfc_message_id } : null,
    register: row.register, registerSha256: row.register_sha256, registerReviewed: !!row.register_reviewed_by,
    expiresAt: row.expires_at };
}
