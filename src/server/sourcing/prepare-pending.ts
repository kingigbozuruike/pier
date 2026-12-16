import type { Actor } from "../actor";
import { getPool } from "../db/pool";
import { prepareApprovalBatch } from "./approval";

/** Background preparation, never a render-time mutation or another buyer step. */
export async function preparePendingBatches(defaultMailbox?: { orgId: string; mailboxId: string }) {
  const { rows } = await getPool().query<Actor & { runId: string; mailboxId: string | null }>(
    `select r.id as "runId", r.org_id as "orgId", u.id as "userId", u.display_name as "displayName", m.role, o.name as "orgName", b.mailbox_id as "mailboxId"
     from sourcing_runs r join users u on u.id = r.created_by
     join memberships m on m.org_id = r.org_id and m.user_id = u.id join orgs o on o.id = r.org_id
     left join sourcing_batch_approvals b on b.org_id = r.org_id and b.run_id = r.id and b.status = 'draft'
     where r.status = 'needs_batch_approval'
       and (b.id is null
         or exists (
           select 1 from sourcing_batch_items i
           join supplier_contacts c on c.org_id = i.org_id and c.id = i.contact_id and not c.archived
           where i.org_id = b.org_id and i.approval_id = b.id
             and (c.email is distinct from i.contact_email or c.name is distinct from i.contact_name)))
       and ((b.id is not null and exists (select 1 from sourcing_mailboxes mb where mb.org_id = b.org_id and mb.id = b.mailbox_id and mb.enabled and mb.provider = 'synthetic'))
         or (b.id is null and (select count(*) from sourcing_mailboxes mb where mb.org_id = r.org_id and mb.enabled and mb.provider = 'synthetic') = 1)
         or (b.id is null and r.org_id = $1))
     order by r.created_at desc, r.id limit 25`,
    [defaultMailbox?.orgId ?? null],
  );
  for (const actor of rows) {
    const mailboxId = actor.mailboxId ?? (actor.orgId === defaultMailbox?.orgId ? defaultMailbox.mailboxId : null);
    try { await prepareApprovalBatch(actor, actor.runId, mailboxId ? { mailboxId } : {}); }
    catch (error) { console.error("Batch preparation failed", actor.runId, error instanceof Error ? error.message : "unknown failure"); }
  }
}
