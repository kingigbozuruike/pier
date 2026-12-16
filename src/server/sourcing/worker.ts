import { getPool } from "../db/pool";
import type { SyntheticMailAdapter } from "../mail/synthetic";
import type { ObjectStore } from "../storage/object-store";
import { drainJobs } from "../workflow/jobs";
import { JOB_DEFINITIONS } from "../workflow/registry";
import { pollSourcingMailbox } from "./ingestion";
import { createDispatchOutboxJob } from "./outbox";
import { createEvaluateSourcingRunJob } from "./progression";

export async function runSourcingWorkerCycle(options: {
  store: ObjectStore;
  adapter: SyntheticMailAdapter;
  workerId?: string;
  maxJobs?: number;
  clock?: () => Date;
}) {
  const db = getPool();
  const { rows: mailboxes } = await db.query<{ id: string; org_id: string }>(
    "select id, org_id from sourcing_mailboxes where provider = 'synthetic' and enabled order by org_id, id",
  );
  const failedMailboxIds: string[] = [];
  for (const mailbox of mailboxes) {
    try {
      await pollSourcingMailbox(options.store, options.adapter, mailbox.org_id, mailbox.id);
    } catch {
      failedMailboxIds.push(mailbox.id);
    }
  }
  const { rowCount } = await db.query(
    `insert into workflow_jobs (org_id, run_id, kind, idempotency_key)
     select r.org_id, r.id, 'evaluate_sourcing_run', 'evaluate:deadline:' || r.id
       from sourcing_runs r
      where r.response_due < ($1::timestamptz at time zone 'UTC')::date
        and (r.status = 'awaiting_quotes' or (r.status = 'recommendation_ready' and exists (
          select 1 from sourcing_rfq_tracking t where t.org_id = r.org_id and t.run_id = r.id and t.status = 'awaiting_reply'
        )))
        and exists (select 1 from outbound_messages o where o.org_id = r.org_id and o.run_id = r.id
                     and o.provider = 'synthetic' and o.accepted_at is not null)
        and not exists (select 1 from workflow_jobs j where j.org_id = r.org_id
                         and j.idempotency_key = 'evaluate:deadline:' || r.id)
     on conflict (org_id, idempotency_key) do nothing`,
    [options.clock?.() ?? new Date()],
  );
  const { rowCount: expiryJobs } = await db.query(
    `insert into workflow_jobs (org_id, run_id, kind, idempotency_key)
     select distinct r.org_id, r.id, 'evaluate_sourcing_run', 'evaluate:expiry:' || r.id || ':' || q.valid_until
       from sourcing_runs r
       join outbound_messages o on o.org_id = r.org_id and o.run_id = r.id and o.provider = 'synthetic' and o.accepted_at is not null
       join quote_revisions q on q.org_id = o.org_id and q.rfq_id = o.rfq_id and q.is_active
      where r.status = 'recommendation_ready'
        and q.valid_until < ($1::timestamptz at time zone 'UTC')::date
     on conflict (org_id, idempotency_key) do nothing`,
    [options.clock?.() ?? new Date()],
  );
  const jobs = await drainJobs({
    ...JOB_DEFINITIONS,
    dispatch_outbox: createDispatchOutboxJob(options.adapter),
    ...(options.clock && { evaluate_sourcing_run: createEvaluateSourcingRunJob(options.clock) }),
  }, options);
  return { jobs, failedMailboxIds, deadlineJobsQueued: rowCount ?? 0, expiryJobsQueued: expiryJobs ?? 0 };
}
