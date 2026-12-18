import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import type { Actor } from "../actor";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import type { GmailBinding, GmailHeaderPage, GmailOperator } from "../mail/gmail-readonly";
import { canonicalHash } from "../sourcing/canonical";
import { admissionHeaders, type AdmissionPolicy } from "./gmail-admission";
import { openGmailCandidateTextReview, type GmailCandidateTextSource } from "./gmail-candidate-text";
import type { GmailReadOnlyPilot } from "./gmail-readonly-pilot";
import { interpretGmailText, type AnthropicMessages } from "./model-interpretation";

export type LiveContext = {
  db: pg.Pool;
  pilot: GmailReadOnlyPilot;
  operator: GmailOperator;
  binding: GmailBinding;
  actor: Actor;
  policy: AdmissionPolicy;
  ready: () => Promise<void>;
};
type ModelOptions = { enabled: true; provider: AnthropicMessages };
type Proposal = Awaited<ReturnType<typeof interpretGmailText>>;

export interface LiveInquiryEnvelope {
  purpose: "pier_gmail_test_inquiry";
  from: string;
  to: string;
  subject: string;
  bodyText: string;
  rfcMessageId: string;
  projectId: string;
  source: { messageId: string; proposalSha256: string };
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
  register: unknown;
  expires_at: Date;
}

const blockedLabels = ["SENT", "SPAM", "TRASH", "DRAFT"];
const ascii = /^[\x20-\x7e]+$/;
const recipientSchema = z.string().trim().toLowerCase().max(254).pipe(z.email()).refine((value) => ascii.test(value));
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

async function retainedPointer(ctx: LiveContext, messageId: string) {
  const { rowCount } = await ctx.db.query(
    `with item as materialized (
       select i.expires_at from gc_gmail_pilot_items i
        where (i.org_id,i.binding_id,i.message_key,i.review_message_id) = ($1,$2,$3,$4)
          and i.disposition in ('candidate','ambiguous')
        for share of i nowait
     ), lease as materialized (
       select h.healthy_at from gc_gmail_retention_health h where exists (select 1 from item) for share of h nowait
     ), locked_state as materialized (
       select item.expires_at, lease.healthy_at, least(
         (select min(expires_at) from gc_gmail_pilot_items),
         (select min(expires_at) from gc_gmail_admission_markers),
         (select min(expires_at) from gc_gmail_test_inquiries)) as earliest
       from item cross join lease
     ), checked as materialized (select *, clock_timestamp() as at from locked_state)
     select 1 from checked where expires_at > at and healthy_at > at - interval '90 seconds' and earliest > at`,
    [...scope(ctx), gmailPilotMessageKey(messageId), messageId],
  );
  if (rowCount !== 1) throw new Error("Gmail message is not retained for review");
}

async function loadInquiry(ctx: LiveContext, id: string, db: pg.Pool | pg.PoolClient = ctx.db, lock = false) {
  const { rows } = await db.query<InquiryRow>(
    `select id, project_id, envelope, envelope_sha256, status, attempt_id, provider_message_id, provider_thread_id,
            rfc_message_id, register, expires_at
       from gc_gmail_test_inquiries
      where id = $1 and (org_id,binding_id) = ($2,$3) and expires_at > clock_timestamp()${lock ? " for update" : ""}`,
    [z.uuid().parse(id), ...scope(ctx)],
  );
  const row = rows[0];
  if (!row) throw new Error("Gmail test inquiry unavailable");
  return row;
}

function draftEnvelope(ctx: LiveContext, proposal: Proposal, projectId: string, messageId: string, recipient: string) {
  const project = ctx.policy.projects.find((item) => item.projectId === projectId);
  const job = proposal.facts.find((fact) => fact.field === "job_reference");
  const jobId = job?.state === "provisional" ? String(job.evidence[0]!.value) : "";
  if (!project || !project.jobIds.some((id) => id.toLowerCase() === jobId.toLowerCase()) || !ascii.test(jobId)) {
    throw new Error("Proposal does not confirm the project job reference");
  }
  const scopes = [...new Set(proposal.facts.filter((fact) => fact.field === "scope")
    .flatMap((fact) => fact.evidence.map(({ value }) => String(value))))];
  if (!scopes.length) throw new Error("Proposal has no source-backed scope");
  const to = recipientSchema.parse(recipient);
  if (to === ctx.binding.email.trim().toLowerCase()) throw new Error("Inquiry recipient must differ from the mailbox");
  return {
    purpose: "pier_gmail_test_inquiry",
    from: ctx.binding.email.trim().toLowerCase(),
    to,
    subject: `Pier test inquiry ${jobId}: lead times`,
    bodyText: [
      "Pier test inquiry with fictional project data only. This is not an RFQ, order or authorization to proceed.",
      "",
      `Job reference: ${jobId}`,
      ...scopes.map((value) => `Scope requested: ${value}`),
      "",
      "Please reply in this thread with one line for each item:",
      "Lead weeks: <number>",
      "Lead basis: <what starts the lead time>",
      "Certainty: estimate or commitment",
      "Exclusions: <text>",
    ].join("\r\n"),
    rfcMessageId: `<pier-test-${randomUUID()}@pier.local>`,
    projectId,
    source: { messageId, proposalSha256: canonicalHash(proposal) },
  } satisfies LiveInquiryEnvelope;
}

export async function proposeLiveInquiry(
  ctx: LiveContext, target: { messageId: string; projectId: string; recipient: string }, model: ModelOptions,
) {
  const key = gmailPilotMessageKey(target.messageId);
  const existing = await ctx.db.query("select 1 from gc_gmail_test_inquiries where (org_id,binding_id,source_message_key) = ($1,$2,$3)",
    [...scope(ctx), key]);
  if (existing.rowCount) throw new Error("A test inquiry already exists for this message");
  const proposal = await ctx.pilot.liveTest(async (connector) => {
    let selected: GmailHeaderPage[number] | undefined;
    const source: GmailCandidateTextSource = {
      kind: "gmail-candidate-text",
      async metadata(request) {
        selected = await connector.inspectTestMessage(ctx.operator, request.messageId, ctx.ready);
        return selected;
      },
      async plainText() {
        if (!selected) throw new Error("Gmail metadata missing");
        const bytes = Buffer.from(await connector.readTestText(ctx.operator, selected, ctx.ready), "utf8");
        return { id: selected.messageId, threadId: selected.threadId, labelIds: selected.labelIds,
          payload: { mimeType: "text/plain", body: { size: bytes.length, data: bytes.toString("base64url") } } };
      },
    };
    const { text, recheck } = await openGmailCandidateTextReview(ctx.db, ctx.binding, ctx.actor.userId,
      { projectId: target.projectId, messageId: target.messageId }, ctx.policy, { enabled: true, source });
    return interpretGmailText(ctx.actor, "project", { messageId: target.messageId, text }, model, recheck);
  });
  const envelope = draftEnvelope(ctx, proposal, target.projectId, target.messageId, target.recipient);
  const sha256 = canonicalHash(envelope);
  await requireGmailRetentionHealthy(ctx.db);
  const { rows } = await ctx.db.query<{ id: string }>(
    `insert into gc_gmail_test_inquiries
       (org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,now() + interval '168 hours') returning id`,
    [...scope(ctx), target.projectId, key, proposal, envelope, sha256],
  );
  return { id: rows[0]!.id, proposal, envelope, sha256 };
}

export async function approveLiveInquiry(ctx: LiveContext, id: string, sha256: string) {
  await requireGmailRetentionHealthy(ctx.db);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'approved', approved_by = $5, approved_at = clock_timestamp()
      where id = $1 and (org_id,binding_id) = ($2,$3) and envelope_sha256 = $4 and status = 'draft'
        and expires_at > clock_timestamp()`,
    [z.uuid().parse(id), ...scope(ctx), z.string().regex(/^[0-9a-f]{64}$/).parse(sha256), ctx.actor.userId],
  );
  if (rowCount !== 1) throw new Error("Inquiry draft is not approvable with that exact digest");
}

function mime(envelope: LiveInquiryEnvelope) {
  const headers = [`From: ${envelope.from}`, `To: ${envelope.to}`, `Subject: ${envelope.subject}`,
    `Message-ID: ${envelope.rfcMessageId}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit"];
  if (headers.some((line) => !ascii.test(line))) throw new Error("Inquiry headers are not sendable");
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${envelope.bodyText}\r\n`, "utf8").toString("base64url");
}

export async function sendLiveInquiry(ctx: LiveContext, id: string, allowedRecipient: string) {
  const allowed = recipientSchema.parse(allowedRecipient);
  const attempt = randomUUID();
  const client = await ctx.db.connect();
  let envelope: LiveInquiryEnvelope;
  try {
    await client.query("begin");
    const row = await loadInquiry(ctx, id, client, true);
    envelope = row.envelope;
    if (row.status !== "approved" || row.attempt_id || canonicalHash(envelope) !== row.envelope_sha256 ||
        envelope.to !== allowed || envelope.from !== ctx.binding.email.trim().toLowerCase()) {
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
  const raw = mime(envelope);
  let sent: { id: string; threadId: string };
  try {
    sent = await ctx.pilot.liveTest((connector) => connector.sendTestMime(ctx.operator, raw, ctx.ready));
  } catch {
    await ctx.db.query("update gc_gmail_test_inquiries set status = 'uncertain' where id = $1 and attempt_id = $2", [id, attempt]);
    throw new Error("Gmail send outcome is uncertain. Do not resend; check Sent mail.");
  }
  await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'provider_accepted', provider_message_id = $3, provider_thread_id = $4
      where id = $1 and attempt_id = $2`, [id, attempt, sent.id, sent.threadId],
  );
  let rfc: string | null = null;
  try {
    const copy = await ctx.pilot.liveTest((connector) => connector.inspectTestMessage(ctx.operator, sent.id, ctx.ready));
    const values = copy.headers.filter(({ name }) => name.toLowerCase() === "message-id").map(({ value }) => value.trim());
    if (copy.threadId === sent.threadId && copy.labelIds.includes("SENT") && values.length === 1 && /^<[^<>\s]{1,500}>$/.test(values[0]!)) rfc = values[0]!;
  } catch {
    rfc = null;
  }
  if (rfc) await ctx.db.query("update gc_gmail_test_inquiries set rfc_message_id = $3 where id = $1 and attempt_id = $2", [id, attempt, rfc]);
  return { providerMessageId: sent.id, threadId: sent.threadId, rfcMessageId: rfc };
}

export async function recordLiveReply(ctx: LiveContext, id: string, messageId: string, model: ModelOptions) {
  const row = await loadInquiry(ctx, id);
  if (row.status !== "provider_accepted" || row.register || !row.rfc_message_id || !row.provider_thread_id) {
    throw new Error("Inquiry is not awaiting a correlated reply");
  }
  const rfc = row.rfc_message_id;
  const register = await ctx.pilot.liveTest(async (connector) => {
    await retainedPointer(ctx, messageId);
    const selected = await connector.inspectTestMessage(ctx.operator, messageId, ctx.ready);
    const headers = admissionHeaders(selected);
    const reason = headers.invalid ? "invalid_metadata"
      : selected.threadId !== row.provider_thread_id ? "thread_mismatch"
        : headers.from.toLowerCase() !== row.envelope.to ? "sender_mismatch"
          : headers.to.length !== 1 || headers.to[0]!.toLowerCase() !== row.envelope.from ? "recipient_mismatch"
            : headers.inReplyTo !== rfc || !headers.references?.includes(rfc) ? "reference_mismatch"
              : selected.labelIds.some((label) => blockedLabels.includes(label)) ? "excluded_label" : null;
    if (reason) throw new Error(`Reply quarantined: ${reason}`);
    await retainedPointer(ctx, messageId);
    const text = await connector.readTestText(ctx.operator, selected, ctx.ready);
    const proposal = await interpretGmailText(ctx.actor, "reply", { messageId, text }, model,
      () => retainedPointer(ctx, messageId));
    if (!proposal.facts.length) throw new Error("Reply has no source-backed facts");
    return { messageId, threadId: selected.threadId, correlatedTo: rfc, proposal };
  });
  await requireGmailRetentionHealthy(ctx.db);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set register = $4, reply_message_key = $5
      where id = $1 and (org_id,binding_id) = ($2,$3) and status = 'provider_accepted' and register is null
        and expires_at > clock_timestamp()`,
    [row.id, ...scope(ctx), register, gmailPilotMessageKey(messageId)],
  );
  if (rowCount !== 1) throw new Error("Register was not updated");
  return register;
}

export async function showLiveInquiry(ctx: LiveContext, id: string) {
  const row = await loadInquiry(ctx, id);
  return { id: row.id, status: row.status, envelope: row.envelope, sha256: row.envelope_sha256,
    sent: row.provider_message_id ? { threadId: row.provider_thread_id, rfcMessageId: row.rfc_message_id } : null,
    register: row.register, expiresAt: row.expires_at };
}
