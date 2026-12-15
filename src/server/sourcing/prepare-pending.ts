import type { Actor } from "../actor";
import { getPool } from "../db/pool";
import { prepareApprovalBatch } from "./approval";

/** Background preparation, never a render-time mutation or another buyer step. */
export async function preparePendingBatches() {
  const { rows } = await getPool().query<Actor & { runId: string }>(
    `select r.id as "runId", r.org_id as "orgId", u.id as "userId", u.display_name as "displayName", m.role, o.name as "orgName"
     from sourcing_runs r join users u on u.id = r.created_by
     join memberships m on m.org_id = r.org_id and m.user_id = u.id join orgs o on o.id = r.org_id
     where r.status = 'needs_batch_approval'
       and not exists (select 1 from sourcing_batch_approvals b where b.org_id = r.org_id and b.run_id = r.id and b.status = 'draft')
       and (select count(*) from sourcing_mailboxes mb where mb.org_id = r.org_id and mb.enabled and mb.provider = 'synthetic') = 1
     order by r.created_at limit 25`,
  );
  for (const actor of rows) {
    try { await prepareApprovalBatch(actor, actor.runId); }
    catch (error) { console.error("Batch preparation failed", actor.runId, error instanceof Error ? error.message : "unknown failure"); }
  }
}
