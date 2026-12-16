import type pg from "pg";
import type { MailAdapter, SendOutcome } from "../mail/adapter";
import { SyntheticMailAdapter } from "../mail/synthetic";
import { enqueueJob, type JobContext, type JobDefinition, type WithJobLease } from "../workflow/jobs";
import { lockSourcingMailbox, mailboxIdentity, mayUseMailbox } from "./approval";
import { canonicalHash } from "./canonical";

interface Outbound {
  id: string;
  mailbox_id: string;
  mailbox_snapshot: unknown;
  rfq_id: string;
  rfq_reference: string;
  supplier_id: string;
  batch_item_id: string;
  approval_status: string;
  provider: string;
  idempotency_key: string;
  recipient_name: string;
  recipient_email: string;
  subject: string;
  body_text: string;
  content_sha256: string;
  status: "queued" | "sending";
}

async function recordOutcome(tx: pg.PoolClient, job: JobContext, message: Outbound, outcome: SendOutcome) {
  const accepted = outcome.status === "provider_accepted";
  await tx.query(
    `update outbound_messages set status = $3, provider_message_id = $4, provider_thread_id = $5,
       provider_receipt = $6, last_error = $7, accepted_at = case when $3 = 'provider_accepted' then now() end,
       failed_at = case when $3 in ('bounced', 'failed') then now() end, updated_at = now()
      where org_id = $1 and id = $2`,
    [job.orgId, message.id, outcome.status, accepted ? outcome.messageId : null, accepted ? outcome.threadId : null,
      outcome.receipt ?? null, accepted ? null : outcome.reason.slice(0, 1000)],
  );
  if (accepted) return;
  await tx.query(
    `update sourcing_rfq_tracking set status = $4, updated_at = now() where org_id = $1 and run_id = $2 and rfq_id = $3`,
    [job.orgId, job.runId, message.rfq_id, outcome.status],
  );
  await tx.query(
    `insert into sourcing_run_exceptions (org_id, run_id, lot_id, kind, severity, message, detail)
     select $1, $2, unnest(lot_ids), $4, 'warning', $5, $6
       from sourcing_batch_items where org_id = $1 and id = $3`,
    [job.orgId, job.runId, message.batch_item_id, "outbound_" + outcome.status,
      "Approved RFQ " + message.rfq_reference + " has outbound status " + outcome.status,
      { outboundId: message.id, rfqId: message.rfq_id, supplierId: message.supplier_id }],
  );
}

async function pendingMessage(tx: pg.PoolClient, job: JobContext, id: string | null = null): Promise<Outbound | undefined> {
  const { rows } = await tx.query<Outbound>(
    `select m.*, a.status as approval_status, a.mailbox_snapshot from outbound_messages m
       join sourcing_batch_approvals a on a.org_id = m.org_id and a.id = m.approval_id
       join sourcing_runs r on r.org_id = m.org_id and r.id = m.run_id
      where m.org_id = $1 and m.run_id = $2 and r.status = 'dispatching' and m.status in ('queued', 'sending')
        and ($3::uuid is null or m.id = $3)
      order by (m.status = 'sending') desc, m.id limit 1 for update of m for share of r`,
    [job.orgId, job.runId, id],
  );
  return rows[0];
}

async function finishDispatch(tx: pg.PoolClient, job: JobContext) {
  const { rows: [result] } = await tx.query(
    `select bool_or(accepted_at is not null) as accepted, bool_or(status = 'bounced') as bounced
       from outbound_messages where org_id = $1 and run_id = $2`,
    [job.orgId, job.runId],
  );
  const scopeRepliesComplete = (result.accepted || result.bounced) && await canCloseUnresolvedScope(tx, job.orgId, job.runId);
  const status = result.accepted || scopeRepliesComplete ? "awaiting_quotes" : "blocked";
  const changed = await tx.query(
    `update sourcing_runs set status = $3, updated_at = now()
      where org_id = $1 and id = $2 and status = 'dispatching'`,
    [job.orgId, job.runId, status],
  );
  if (changed.rowCount) {
    await tx.query(
      `insert into sourcing_run_events (org_id, run_id, from_status, to_status, actor_kind, job_id, reason)
       values ($1,$2,'dispatching',$3,'system',$4,$5)`,
      [job.orgId, job.runId, status, job.jobId, result.accepted ? "dispatch_complete" : "no_provider_acceptance"],
    );
    if (status === "awaiting_quotes") {
      const { rowCount } = await tx.query(
        `select 1 from sourcing_rfq_tracking t
           join outbound_messages o on o.org_id = t.org_id and o.run_id = t.run_id and o.rfq_id = t.rfq_id
          where t.org_id = $1 and t.run_id = $2 and t.reply_count > 0 and o.provider = 'synthetic' limit 1`,
        [job.orgId, job.runId],
      );
      if (rowCount || scopeRepliesComplete) {
        await enqueueJob(tx, { orgId: job.orgId, runId: job.runId, kind: "evaluate_sourcing_run", idempotencyKey: "evaluate:dispatch:" + job.runId });
      }
    }
  }
}

export async function dispatchOutboxJob(lease: WithJobLease, job: JobContext, adapter: MailAdapter) {
  for (;;) {
    const claim = await lease(async (tx) => {
      const message = await pendingMessage(tx, job);
      if (!message) {
        await finishDispatch(tx, job);
        return null;
      }
      if (message.status === "sending") {
        await recordOutcome(tx, job, message, { status: "uncertain", reason: "A previous send attempt did not record its result" });
        return {};
      }
      await tx.query(
        `update outbound_messages set status = 'sending', attempts = attempts + 1, updated_at = now()
          where org_id = $1 and id = $2`, [job.orgId, message.id],
      );
      return { id: message.id, mailboxId: message.mailbox_id };
    });
    if (!claim) return;
    if (!claim.id || !claim.mailboxId) continue;
    const { id, mailboxId } = claim;

    await lease(async (tx) => {
      const { mailbox } = await lockSourcingMailbox(tx, job.orgId, mailboxId);
      const message = await pendingMessage(tx, job, id);
      if (!message || message.status !== "sending") return;
      let outcome: SendOutcome;
      if (message.approval_status !== "approved" || !mayUseMailbox(mailbox) || message.provider !== mailbox.provider
        || canonicalHash(mailboxIdentity(mailbox)) !== canonicalHash(message.mailbox_snapshot)
        || canonicalHash({ subject: message.subject, bodyText: message.body_text }) !== message.content_sha256) {
        outcome = { status: "failed", reason: "The approved envelope or mailbox is no longer authorized" };
      } else {
        try {
          outcome = await adapter.send({
            mailbox, idempotencyKey: message.idempotency_key, recipientName: message.recipient_name,
            recipientEmail: message.recipient_email, subject: message.subject, bodyText: message.body_text,
            rfqReference: message.rfq_reference,
          });
        } catch {
          outcome = { status: "uncertain", reason: "The adapter did not provide a definitive send outcome" };
        }
      }
      await recordOutcome(tx, job, message, outcome);
    });
  }
}

export function createDispatchOutboxJob(adapter: MailAdapter): JobDefinition {
  return {
    runExternal: (lease, job) => dispatchOutboxJob(lease, job, adapter),
    async onFinalFailure(tx, job) {
      for (;;) {
        const message = await pendingMessage(tx, job);
        if (!message) break;
        await recordOutcome(tx, job, message, message.status === "sending"
          ? { status: "uncertain", reason: "The final dispatch attempt stopped before recording its result" }
          : { status: "failed", reason: "The dispatch job exhausted its attempts before sending" });
      }
      await finishDispatch(tx, job);
    },
  };
}

export const syntheticMailAdapter = new SyntheticMailAdapter();
import { canCloseUnresolvedScope } from "./request-progress";
