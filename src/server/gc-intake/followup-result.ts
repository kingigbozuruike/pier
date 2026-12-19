import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import type { MailEnvelope, SendOutcome } from "../mail/adapter";
import { SyntheticMailAdapter } from "../mail/synthetic";
import { lockSourcingMailbox, mayUseMailbox } from "../sourcing/approval";
import { canonicalHash } from "../sourcing/canonical";
import { readDecisionDraft } from "./decision-approval";

const lock = (db: Db, actor: Actor) =>
  db.query("select pg_advisory_xact_lock(hashtext('gc_intake'), hashtext($1))", [actor.orgId]);
const note = z.string().trim().min(1).max(1000);

type TerminalOutcome = SendOutcome | { status: "invalidated"; reason: string };
type AttemptStatus = "queued" | "sending" | "provider_accepted" | "invalidated" | "bounced" | "failed" | "uncertain";
interface Attempt {
  id: string; baseline_id: string; draft_id: string; payload_sha256: string; status: AttemptStatus;
  attempt_id: string | null; finished_at: Date | null; provider_message_id: string | null; provider_thread_id: string | null;
  outcome_reason: string | null; lease_until: Date | null;
}

async function requireAdmin(db: Db, actor: Actor) {
  const { rowCount } = await db.query("select 1 from memberships where org_id=$1 and user_id=$2 and role='admin'", [actor.orgId, actor.userId]);
  if (actor.role !== "admin" || !rowCount) throw notFound("Authorized approver");
}

export async function queueFollowupAttempt(actor: Actor, projectId: string, baselineId: string, draftId: string) {
  if (![baselineId, draftId].every(isUuid)) throw invalid("Invalid follow-up identifiers");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireAdmin(db, actor);
    await lock(db, actor);
    const { draft, status } = await readDecisionDraft(db, actor, projectId, baselineId, draftId);
    if (status !== "approved") throw conflict("Only the current approved decision can be queued");
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_followup_attempts (org_id,project_id,baseline_id,draft_id,payload_sha256,queued_by)
       values ($1,$2,$3,$4,$5,$6) on conflict do nothing returning id`,
      [actor.orgId, projectId, baselineId, draft.id, draft.payload_sha256, actor.userId]);
    if (!rows[0]) throw conflict("This approval already has a follow-up attempt");
    await recordAudit(db, actor, { eventType: "gc_followup.queued", entityType: "gc_followup_attempt", entityId: rows[0].id,
      projectId, metadata: { baselineId, draftId, payloadSha256: draft.payload_sha256 } });
    return rows[0];
  });
}

async function finish(db: Db, actor: Actor, row: Attempt, projectId: string, outcome: TerminalOutcome) {
  const accepted = outcome.status === "provider_accepted";
  await db.query(
    `update gc_followup_attempts set status=$3, finished_at=now(), lease_until=null, provider_message_id=$4,
            provider_thread_id=$5, outcome_reason=$6 where org_id=$1 and id=$2`,
    [actor.orgId, row.id, outcome.status, accepted ? outcome.messageId : null, accepted ? outcome.threadId : null,
      accepted ? null : outcome.reason.slice(0, 500)]);
  await recordAudit(db, actor, { eventType: `gc_followup.${outcome.status}`, entityType: "gc_followup_attempt", entityId: row.id,
    projectId, metadata: { draftId: row.draft_id, payloadSha256: row.payload_sha256 } });
  return { id: row.id, status: outcome.status };
}

export async function dispatchFollowupAttempt(actor: Actor, projectId: string, attemptId: string,
  adapter = new SyntheticMailAdapter<MailEnvelope>()) {
  if (!isUuid(attemptId)) throw notFound("Follow-up attempt");
  const claim = await claimAttempt();
  if (claim.waiting) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return dispatchFollowupAttempt(actor, projectId, attemptId, adapter);
  }
  if (claim.result) return claim.result;
  return sendClaimed(claim);

  function claimAttempt() {
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireAdmin(db, actor);
    await lock(db, actor);
    const { rows: [row] } = await db.query<Attempt>(
      "select * from gc_followup_attempts where org_id=$1 and project_id=$2 and id=$3 for update", [actor.orgId, projectId, attemptId]);
    if (!row) throw notFound("Follow-up attempt");
    if (row.status === "sending" && row.lease_until && row.lease_until > new Date()) return { waiting: true as const };
    if (row.status === "sending") {
      return { result: await finish(db, actor, row, projectId, { status: "uncertain", reason: "A previous send attempt did not record its result. Do not resend." }) };
    }
    if (row.status !== "queued") return { result: { id: row.id, status: row.status } };
    const attempt = crypto.randomUUID();
    await db.query(
      `update gc_followup_attempts set status='sending', attempt_id=$3, lease_until=clock_timestamp()+interval '2 minutes'
        where org_id=$1 and id=$2`, [actor.orgId, row.id, attempt]);
    return { id: row.id, attempt };
  });
  }

  function sendClaimed(claim: { id?: string; attempt?: string }) {
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireAdmin(db, actor);
    await lock(db, actor);
    const { rows: [row] } = await db.query<Attempt>(
      `select * from gc_followup_attempts where org_id=$1 and id=$2 and attempt_id=$3 and status='sending'
         and lease_until>clock_timestamp() for update`, [actor.orgId, claim.id, claim.attempt]);
    if (!row) return null;
    const { draft, status } = await readDecisionDraft(db, actor, projectId, row.baseline_id, row.draft_id);
    const payload = draft.payload as { participant: { name: string; email: string }; subject: string; body: string };
    const { rows: [inquiry] } = await db.query<{ mailbox_id: string }>(
      `select o.mailbox_id from gc_followup_participants p join gc_inquiry_outbox o on o.org_id=p.org_id and o.id=p.inquiry_id
        where p.org_id=$1 and p.id=$2`, [actor.orgId, draft.participant_id]);
    if (status !== "approved" || draft.payload_sha256 !== row.payload_sha256 || canonicalHash(draft.payload) !== row.payload_sha256
      || !inquiry || !payload.participant.email.endsWith(".invalid")) {
      return finish(db, actor, row, projectId, { status: "invalidated", reason: "The approval no longer matches the current decision." });
    }
    const { mailbox } = await lockSourcingMailbox(db as never, actor.orgId, inquiry.mailbox_id);
    if (!mayUseMailbox(mailbox) || mailbox.liveSendEnabled || !mailbox.address.endsWith(".invalid")) {
      return finish(db, actor, row, projectId, { status: "invalidated", reason: "An enabled fictional synthetic mailbox is required." });
    }
    let outcome: TerminalOutcome;
    try {
      outcome = await adapter.send({ mailbox, idempotencyKey: `gc-followup:${row.id}`, recipientName: payload.participant.name,
        recipientEmail: payload.participant.email, subject: payload.subject, bodyText: payload.body });
    } catch {
      outcome = { status: "uncertain", reason: "The synthetic adapter did not provide a definitive result. Do not resend." };
    }
    return finish(db, actor, row, projectId, outcome);
  });
  }
}

export async function readFollowupState(db: Db, actor: Actor, projectId: string, attemptId: string) {
  const { rows: [attempt] } = await db.query<Attempt & { inquiry_id: string }>(
    `select a.*, b.inquiry_id from gc_followup_attempts a join gc_forecast_baselines b on b.org_id=a.org_id and b.id=a.baseline_id
      where a.org_id=$1 and a.project_id=$2 and a.id=$3`, [actor.orgId, projectId, attemptId]);
  if (!attempt) throw notFound("Follow-up attempt");
  const { rows: [closure] } = await db.query(
    "select * from gc_followup_closures where org_id=$1 and attempt_id=$2", [actor.orgId, attemptId]);
  let reply: { id: string; stored_at: Date } | undefined;
  let revision: { id: string } | undefined;
  if (attempt.status === "provider_accepted") {
    reply = (await db.query<{ id: string; stored_at: Date }>(
      `select r.id, r.stored_at from gc_trade_replies r
        where r.org_id=$1 and r.inquiry_id=$2 and r.quarantine_reason is null and r.stored_at > $3
          and not exists (select 1 from gc_trade_replies n where n.org_id=r.org_id and n.prior_reply_id=r.id)`,
      [actor.orgId, attempt.inquiry_id, attempt.finished_at])).rows[0];
    if (reply) revision = (await db.query<{ id: string }>(
      `select r.id from gc_forecast_revisions r where r.org_id=$1 and r.baseline_id=$2 and r.reply_id=$3
         and not exists (select 1 from gc_forecast_revisions n where n.org_id=r.org_id and n.baseline_id=r.baseline_id and n.prior_revision_id=r.id)`,
      [actor.orgId, attempt.baseline_id, reply.id])).rows[0];
  }
  const state = closure ? "closed"
    : attempt.status === "queued" || attempt.status === "sending" ? "not_sent"
    : attempt.status !== "provider_accepted" ? "open_send_failed_or_uncertain"
    : !reply ? "awaiting_reply" : !revision ? "reply_matched_forecast_unreviewed" : "ready_to_close";
  return { attempt, reply: reply ?? null, revision: revision ?? null, closure: closure ?? null, state };
}

export async function closeFollowup(actor: Actor, projectId: string, attemptId: string, input: {
  resolution: "resolved" | "unresolved"; reason: string;
}) {
  if (!isUuid(attemptId) || !note.safeParse(input.reason).success || !["resolved", "unresolved"].includes(input.resolution)) {
    throw invalid("Invalid follow-up closure");
  }
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireAdmin(db, actor);
    await lock(db, actor);
    const state = await readFollowupState(db, actor, projectId, attemptId);
    if (state.closure) throw conflict("Follow-up already closed");
    if (state.attempt.status === "queued" || state.attempt.status === "sending") throw conflict("An unsent follow-up cannot be closed");
    if (input.resolution === "resolved" && state.state !== "ready_to_close") {
      throw conflict("Resolved requires a matched reply and the accepted forecast revision it produced");
    }
    await db.query(
      `insert into gc_followup_closures (org_id,baseline_id,attempt_id,resolution,reply_id,forecast_revision_id,note,closed_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [actor.orgId, state.attempt.baseline_id, attemptId, input.resolution,
        input.resolution === "resolved" ? state.reply!.id : null, input.resolution === "resolved" ? state.revision!.id : null,
        input.reason.trim(), actor.userId]);
    await recordAudit(db, actor, { eventType: "gc_followup.closed", entityType: "gc_followup_attempt", entityId: attemptId,
      projectId, metadata: { resolution: input.resolution } });
    return { attemptId, resolution: input.resolution };
  });
}

export async function getFollowupState(actor: Actor, projectId: string, attemptId: string) {
  if (!isUuid(attemptId)) throw notFound("Follow-up attempt");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    return readFollowupState(db, actor, projectId, attemptId);
  });
}
