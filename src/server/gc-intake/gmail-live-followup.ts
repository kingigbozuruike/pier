import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { canonicalHash } from "../sourcing/canonical";
import type { LiveContext } from "./gmail-live-test";
import { longDate } from "./inquiry-draft";
import { isMailboxBusy } from "./mailbox-busy";
import { returnByDate } from "./reply-clock";
import { approvedRecipient } from "./trade-directory";

const ascii = /^[\x20-\x7e]+$/;
const line = z.string().trim().min(1).max(300).refine((value) => ascii.test(value));
const body = z.string().trim().min(1).max(2000).refine((value) => /^[\x20-\x7e\r\n]+$/.test(value));
const digest = /^[0-9a-f]{64}$/;
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

export interface LiveFollowupEnvelope {
  purpose: "pier_gmail_test_followup";
  from: string;
  to: string;
  subject: string;
  bodyText: string;
  rfcMessageId: string;
  inReplyTo: string;
  references: string;
  projectId: string;
  source: { inquiryId: string; threadId: string; forecastRevisionId: string; registerSha256: string; ownerId: string };
  objective: string;
  selection: string;
  /** ISO calendar date the counterpart is asked to reply by; part of the approved digest. */
  returnBy: string;
}

interface Row {
  id: string; inquiry_id: string; forecast_revision_id: string; envelope: LiveFollowupEnvelope; envelope_sha256: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "thread_mismatch" | "uncertain"; attempt_id: string | null;
  provider_message_id: string | null; provider_thread_id: string | null; rfc_message_id: string | null;
}
interface InquiryState {
  id: string; project_id: string; status: string; envelope: { from: string; to: string; subject: string };
  provider_thread_id: string | null; rfc_message_id: string | null; register_sha256: string | null; register_reviewed_by: string | null;
  /** Which recorded baseline version the forecast stands on; a revision from an older one is stale. */
  baseline_version: number;
  forecast_revisions: { id: string; registerSha256: string; baselineVersion?: number }[]; expires_at: Date;
}

/** The revision a follow-up may be pinned to: the last one accepted against the current baseline. */
function currentRevision(inquiry: InquiryState) {
  const version = inquiry.baseline_version ?? 1;
  return inquiry.forecast_revisions.filter((item) => (item.baselineVersion ?? 1) === version).at(-1) ?? null;
}

const header = (selected: { headers: { name: string; value: string }[] }, name: string) =>
  selected.headers.filter((item) => item.name.toLowerCase() === name.toLowerCase()).map(({ value }) => value.trim());

async function inquiryState(ctx: LiveContext, id: string, db: pg.Pool | pg.PoolClient, lock: boolean) {
  const { rows } = await db.query<InquiryState>(
    `select id, project_id, status, envelope, provider_thread_id, rfc_message_id, register_sha256, register_reviewed_by,
            baseline_version, forecast_revisions, expires_at
       from gc_gmail_test_inquiries
      where id = $1 and (org_id,binding_id) = ($2,$3) and expires_at > clock_timestamp() + interval '10 minutes'${lock ? " for update" : ""}`,
    [z.uuid().parse(id), ...scope(ctx)]);
  if (!rows[0]) throw new Error("Inquiry unavailable for follow-up");
  return rows[0];
}

async function load(ctx: LiveContext, followupId: string, db: pg.Pool | pg.PoolClient = ctx.db, lock = false) {
  const { rows } = await db.query<Row>(
    `select id, inquiry_id, forecast_revision_id, envelope, envelope_sha256, status, attempt_id, provider_message_id,
            provider_thread_id, rfc_message_id
       from gc_gmail_test_followups where id = $1 and (org_id,binding_id) = ($2,$3)${lock ? " for update" : ""}`,
    [z.uuid().parse(followupId), ...scope(ctx)]);
  if (!rows[0]) throw new Error("Follow-up unavailable");
  return rows[0];
}

export async function liveKnownThreads(db: pg.Pool, orgId: string, bindingId: string) {
  // One entry per thread, carrying every RFC id that thread legitimately quotes: the inquiry and each
  // accepted follow-up. A second follow-up must not make a thread's own references look ambiguous.
  const { rows } = await db.query<{ project_id: string; provider_thread_id: string; recipient: string;
    reference_ids: string[] }>(
    `select q.project_id, q.provider_thread_id, q.envelope->>'to' as recipient,
            array_remove(array[q.rfc_message_id] || coalesce(array_agg(f.rfc_message_id) filter
              (where f.rfc_message_id is not null), '{}'), null) as reference_ids
       from gc_gmail_test_inquiries q
       left join gc_gmail_test_followups f on f.inquiry_id = q.id and f.status = 'provider_accepted'
         and f.provider_thread_id = q.provider_thread_id
      where (q.org_id,q.binding_id) = ($1,$2) and q.status = 'provider_accepted' and q.rfc_message_id is not null
        and q.expires_at > clock_timestamp()
      group by q.id, q.project_id, q.provider_thread_id, q.envelope->>'to', q.rfc_message_id`, [orgId, bindingId]);
  return rows.map((row) => ({ projectId: row.project_id, threadId: row.provider_thread_id, sender: row.recipient,
    referenceIds: row.reference_ids }));
}

/** The question, the date it is needed by written out, and the sender's sign-off when there is one. */
export function followupBodyText(question: string, returnBy: string, signOff: string[] = []) {
  return `${question.replace(/\r?\n/g, "\r\n")}\r\n\r\n`
    + `Please reply by ${longDate(returnBy)}, or say if you cannot respond by then.`
    + (signOff.length ? `\r\n\r\nThank you,\r\n${signOff.join("\r\n")}` : "");
}

export async function draftLiveFollowup(ctx: LiveContext, inquiryId: string, input: {
  forecastRevisionId: string; objective: string; selection: string; bodyText: string; signOff?: string[];
}) {
  const parsed = z.strictObject({ forecastRevisionId: z.uuid(), objective: line, selection: line, bodyText: body,
    signOff: z.array(line).max(3).default([]) }).parse(input);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const inquiry = await inquiryState(ctx, inquiryId, client, true);
    const tip = currentRevision(inquiry);
    if (inquiry.status !== "provider_accepted" || !inquiry.rfc_message_id || !inquiry.provider_thread_id ||
        !inquiry.register_sha256 || !inquiry.register_reviewed_by || !tip) {
      throw new Error("Inquiry has no reviewed reply and accepted forecast to follow up on");
    }
    if (tip.id !== parsed.forecastRevisionId) throw new Error("Forecast revision is stale");
    const returnBy = returnByDate(new Date());
    const bodyText = followupBodyText(parsed.bodyText, returnBy, parsed.signOff);
    if (bodyText.length > 2200) throw new Error("Follow-up body is too long to carry a return-by date");
    const envelope: LiveFollowupEnvelope = {
      purpose: "pier_gmail_test_followup", from: inquiry.envelope.from, to: inquiry.envelope.to,
      subject: inquiry.envelope.subject.startsWith("Re: ") ? inquiry.envelope.subject : `Re: ${inquiry.envelope.subject}`,
      bodyText, rfcMessageId: `<pier-test-${randomUUID()}@pier.local>`,
      inReplyTo: inquiry.rfc_message_id, references: inquiry.rfc_message_id, projectId: inquiry.project_id,
      source: { inquiryId: inquiry.id, threadId: inquiry.provider_thread_id, forecastRevisionId: tip.id,
        registerSha256: tip.registerSha256, ownerId: ctx.actor.userId },
      objective: parsed.objective, selection: parsed.selection, returnBy,
    };
    if (!ascii.test(envelope.subject)) throw new Error("Follow-up headers are not sendable");
    const sha256 = canonicalHash(envelope);
    const { rows } = await client.query<{ id: string }>(
      `insert into gc_gmail_test_followups (org_id,binding_id,inquiry_id,forecast_revision_id,envelope,envelope_sha256,created_by)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [...scope(ctx), inquiry.id, tip.id, envelope, sha256, ctx.actor.userId]);
    await client.query("commit");
    return { id: rows[0]!.id, envelope, sha256 };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    if ((error as { code?: string }).code === "23505") {
      throw new Error("A follow-up for this inquiry is still unresolved — an unsent draft, an in-flight send or an "
        + "uncertain outcome — so another cannot be drafted until it is resolved");
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function approveLiveFollowup(ctx: LiveContext, followupId: string, sha256: string) {
  await requireGmailRetentionHealthy(ctx.db);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_followups f set status = 'approved', approved_by = $5, approved_at = clock_timestamp()
       from gc_gmail_test_inquiries i
      where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and f.envelope_sha256 = $4 and f.status = 'draft'
        and i.id = f.inquiry_id and i.expires_at > clock_timestamp() + interval '10 minutes'
        and i.forecast_revisions->-1->>'id' = f.forecast_revision_id::text
        and coalesce((i.forecast_revisions->-1->>'baselineVersion')::int, 1) = i.baseline_version`,
    [z.uuid().parse(followupId), ...scope(ctx), z.string().regex(digest).parse(sha256), ctx.actor.userId]);
  if (rowCount !== 1) throw new Error("Follow-up draft is not approvable with that exact digest or its forecast changed");
}

function mime(envelope: LiveFollowupEnvelope) {
  const headers = [`From: ${envelope.from}`, `To: ${envelope.to}`, `Subject: ${envelope.subject}`,
    `Message-ID: ${envelope.rfcMessageId}`, `In-Reply-To: ${envelope.inReplyTo}`, `References: ${envelope.references}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit"];
  if (headers.some((value) => !ascii.test(value))) throw new Error("Follow-up headers are not sendable");
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${envelope.bodyText}\r\n`, "utf8").toString("base64url");
}

async function readBack(ctx: LiveContext, row: Row, inquiryThreadId: string) {
  const copy = await ctx.pilot.liveTest((connector) => connector.inspectTestMessage(ctx.operator, row.provider_message_id!, ctx.ready));
  const ids = header(copy, "Message-ID");
  if (copy.threadId !== inquiryThreadId || copy.threadId !== row.provider_thread_id || !copy.labelIds.includes("SENT") ||
      ids.length !== 1 || !/^<[^<>\s]{1,500}>$/.test(ids[0]!)) {
    throw new Error("Follow-up Sent copy did not confirm one Message-ID on the inquiry thread");
  }
  const { rowCount } = await ctx.db.query(
    "update gc_gmail_test_followups set rfc_message_id = $3 where id = $1 and attempt_id = $2 and status = 'provider_accepted' and rfc_message_id is null",
    [row.id, row.attempt_id, ids[0]]);
  if (rowCount !== 1) throw new Error("Follow-up Sent copy was not recorded");
  return ids[0]!;
}

/** A follow-up goes to the same approved directory contact the inquiry went to, and nowhere else. */
export async function sendLiveFollowup(ctx: LiveContext, followupId: string, allowlist: readonly string[]) {
  const current = await load(ctx, followupId);
  const allowed = approvedRecipient(allowlist, current.envelope.to);
  if (!allowed) throw new Error("Follow-up is not an approved exact send for the allowed recipient");
  if (current.status === "thread_mismatch") throw new Error("Gmail accepted the follow-up on a different thread. Do not resend; check Sent mail.");
  if (current.status === "provider_accepted") {
    const inquiry = await inquiryState(ctx, current.inquiry_id, ctx.db, false);
    const rfc = current.rfc_message_id ?? await readBack(ctx, current, inquiry.provider_thread_id!);
    return { providerMessageId: current.provider_message_id, threadId: current.provider_thread_id, rfcMessageId: rfc };
  }
  const attempt = randomUUID();
  const client = await ctx.db.connect();
  let row: Row;
  let inquiryThreadId: string;
  try {
    await client.query("begin");
    await client.query("set local synchronous_commit = on");
    row = await load(ctx, followupId, client, true);
    const inquiry = await inquiryState(ctx, row.inquiry_id, client, true);
    const tip = currentRevision(inquiry);
    if (row.status !== "approved" || row.attempt_id || canonicalHash(row.envelope) !== row.envelope_sha256 ||
        row.envelope.to !== allowed || row.envelope.to !== inquiry.envelope.to || row.envelope.from !== ctx.binding.email.trim().toLowerCase() ||
        row.envelope.inReplyTo !== inquiry.rfc_message_id || row.envelope.source.threadId !== inquiry.provider_thread_id ||
        tip?.id !== row.forecast_revision_id) {
      throw new Error("Follow-up is not an approved exact send for the allowed recipient");
    }
    inquiryThreadId = inquiry.provider_thread_id!;
    await client.query("update gc_gmail_test_followups set status = 'sending', attempt_id = $2 where id = $1", [row.id, attempt]);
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
      `select 1 from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
        where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and f.status = 'sending' and f.attempt_id = $4
          and f.envelope_sha256 = $5 and f.envelope->>'to' = $6 and f.approved_at is not null
          and i.forecast_revisions->-1->>'id' = f.forecast_revision_id::text
          and coalesce((i.forecast_revisions->-1->>'baselineVersion')::int, 1) = i.baseline_version
          and i.expires_at > clock_timestamp() + interval '5 minutes'
          and exists (select 1 from gc_gmail_retention_health h where h.healthy_at > clock_timestamp() - interval '90 seconds')`,
      [row.id, ...scope(ctx), attempt, row.envelope_sha256, allowed]);
    if (rowCount !== 1) throw new Error("Follow-up attempt is no longer dispatchable");
  };
  let sent: { id: string; threadId: string };
  try {
    sent = await ctx.pilot.liveTest((connector) => connector.sendTestMime(ctx.operator, mime(envelope), ctx.ready, dispatchable, inquiryThreadId));
  } catch (error) {
    if (error instanceof Error && error.message === "Gmail send not submitted") {
      await ctx.db.query("update gc_gmail_test_followups set status = 'approved', attempt_id = null where id = $1 and attempt_id = $2 and status = 'sending'",
        [row.id, attempt]);
      throw new Error("Follow-up send not submitted; nothing was sent. Fix the gate and run send again.");
    }
    if (isMailboxBusy(error)) {
      await ctx.db.query("update gc_gmail_test_followups set status = 'approved', attempt_id = null where id = $1 and attempt_id = $2 and status = 'sending'",
        [row.id, attempt]);
      throw error;
    }
    await ctx.db.query("update gc_gmail_test_followups set status = 'uncertain' where id = $1 and attempt_id = $2", [row.id, attempt]);
    throw new Error("Gmail send outcome is uncertain. Do not resend; check Sent mail.");
  }
  const accepted = await ctx.db.query(
    "update gc_gmail_test_followups set status = $5, provider_message_id = $3, provider_thread_id = $4 where id = $1 and attempt_id = $2 and status = 'sending'",
    [row.id, attempt, sent.id, sent.threadId, sent.threadId === inquiryThreadId ? "provider_accepted" : "thread_mismatch"]).catch(() => ({ rowCount: 0 }));
  if (accepted.rowCount !== 1) {
    throw new Error("Gmail send outcome is uncertain: Gmail accepted it but Pier did not record it. Do not resend; check Sent mail.");
  }
  if (sent.threadId !== inquiryThreadId) {
    throw new Error("Gmail accepted the follow-up on a different thread than the inquiry. Do not resend; check Sent mail.");
  }
  let rfcMessageId: string | null = null;
  try {
    rfcMessageId = await readBack(ctx, { ...row, status: "provider_accepted", attempt_id: attempt, provider_message_id: sent.id,
      provider_thread_id: sent.threadId }, inquiryThreadId);
  } catch {
    rfcMessageId = null;
  }
  return { providerMessageId: sent.id, threadId: sent.threadId, rfcMessageId };
}

export async function showLiveFollowup(ctx: LiveContext, followupId: string) {
  const row = await load(ctx, followupId);
  await inquiryState(ctx, row.inquiry_id, ctx.db, false);
  const { rows } = await ctx.db.query(
    `select r.reply, r.reply_sha256, v.reviewed_register, v.reviewed_sha256, v.reviewed_by
       from gc_gmail_followup_replies r left join gc_gmail_followup_reviews v on v.reply_id = r.id
      where r.followup_id = $1`, [row.id]);
  return { id: row.id, status: row.status, envelope: row.envelope, sha256: row.envelope_sha256,
    sent: row.provider_message_id ? { threadId: row.provider_thread_id, rfcMessageId: row.rfc_message_id } : null,
    reply: rows[0] ?? null };
}
