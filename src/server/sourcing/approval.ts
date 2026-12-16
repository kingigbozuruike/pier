import type pg from "pg";
import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { isUuid, withTx } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import type { Mailbox, MailProvider } from "../mail/adapter";
import { trimDecimal } from "../packages/service";
import { renderRfq, rfqBlockers, RFQ_GENERATOR_VERSION, type RfqOutputLine } from "../rfqs/output";
import { newReference } from "../rfqs/service";
import { enqueueJob } from "../workflow/jobs";
import { canonicalHash, sha256Hex } from "./canonical";
import { lockSourcingJob } from "./job-lock";
import { chooseContact, type PlanningContact } from "./planner";

const mailboxInput = z.object({
  id: z.uuid().optional(),
  provider: z.enum(["synthetic", "live_gated"]).default("synthetic"),
  address: z.email().max(320).trim().toLowerCase(),
  displayName: z.string().trim().min(1).max(200),
  enabled: z.boolean().default(false),
});

type MailboxRow = {
  id: string; org_id: string; provider: MailProvider; address: string; display_name: string;
  enabled: boolean; live_send_enabled: boolean; created_by: string;
};

export function mapMailbox(row: MailboxRow): Mailbox {
  return {
    id: row.id, orgId: row.org_id, provider: row.provider, address: row.address, displayName: row.display_name,
    enabled: row.enabled, liveSendEnabled: row.live_send_enabled,
  };
}

export function mailboxIdentity(m: Mailbox) {
  return { id: m.id, provider: m.provider, address: m.address, displayName: m.displayName };
}

export async function configureSourcingMailbox(actor: Actor, input: unknown): Promise<Mailbox> {
  if (actor.role !== "admin") throw notFound("Sourcing mailbox");
  const parsed = mailboxInput.safeParse(input);
  if (!parsed.success) throw invalid("Check the sourcing mailbox details");
  const { id, provider, address, displayName, enabled } = parsed.data;
  if (provider === "live_gated" && enabled) throw conflict("Live sourcing mail is disabled");
  return withTx(async (tx) => {
    // Serialize tenant mailbox changes and check for a conflicting address before writing.
    await tx.query("select id from orgs where id = $1 for update", [actor.orgId]);
    const duplicate = await tx.query(
      "select id from sourcing_mailboxes where org_id = $1 and address = $2 and id is distinct from $3",
      [actor.orgId, address, id ?? null],
    );
    if (duplicate.rowCount) throw conflict("This sourcing mailbox already exists");
    const { rows } = id
      ? await tx.query<MailboxRow>(
        `update sourcing_mailboxes set provider = $2, address = $3, display_name = $4, enabled = $5,
           live_send_enabled = false, updated_at = now() where org_id = $1 and id = $6 returning *`,
        [actor.orgId, provider, address, displayName, enabled, id],
      )
      : await tx.query<MailboxRow>(
        `insert into sourcing_mailboxes (org_id, provider, address, display_name, enabled, created_by)
         values ($1, $2, $3, $4, $5, $6) returning *`,
        [actor.orgId, provider, address, displayName, enabled, actor.userId],
      );
    if (!rows[0]) throw notFound("Sourcing mailbox");
    await recordAudit(tx, actor, {
      eventType: "sourcing.mailbox_configured", entityType: "sourcing_mailbox", entityId: rows[0].id,
      metadata: { provider, enabled },
    });
    return mapMailbox(rows[0]);
  });
}

export async function lockSourcingMailbox(tx: pg.PoolClient, orgId: string, mailboxId: string) {
  if (!isUuid(mailboxId)) throw notFound("Sourcing mailbox");
  const { rows } = await tx.query<MailboxRow>(
    "select * from sourcing_mailboxes where org_id = $1 and id = $2 for share",
    [orgId, mailboxId],
  );
  if (!rows[0]) throw notFound("Sourcing mailbox");
  return { mailbox: mapMailbox(rows[0]), createdBy: rows[0].created_by };
}

export function mayUseMailbox(mailbox: Mailbox): boolean {
  return mailbox.enabled && mailbox.provider === "synthetic";
}

async function lockRun(tx: pg.PoolClient, actor: Actor, runId: string) {
  if (!isUuid(runId)) throw notFound("Sourcing run");
  const { rows: [context] } = await tx.query<{ project_id: string }>(
    "select project_id from sourcing_runs where org_id = $1 and id = $2", [actor.orgId, runId],
  );
  if (!context) throw notFound("Sourcing run");
  const project = await requireProject(tx, actor, context.project_id);
  if (project.jobReference !== null) await lockSourcingJob(tx, actor.orgId, project.jobReference);
  const { rows } = await tx.query(
    `select r.*, r.response_due::text as respond_by, v.need_by::text as need_by, v.currency,
            v.delivery_basis, v.delivery_location, v.delivery_notes, p.name as package_name
       from sourcing_runs r
       join package_revisions v on v.org_id = r.org_id and v.id = r.package_revision_id
       join packages p on p.org_id = r.org_id and p.id = r.package_id
      where r.org_id = $1 and r.id = $2 for update of r`,
    [actor.orgId, runId],
  );
  const run = rows[0];
  if (!run) throw notFound("Sourcing run");
  if (run.status !== "needs_batch_approval") throw conflict("This sourcing run is not awaiting batch approval");
  return { run, project };
}

const batchOptions = z.object({
  mailboxId: z.uuid().optional(),
  buyerNote: z.string().trim().max(2000).optional(),
  items: z.array(z.object({
    supplierId: z.uuid(),
    contactId: z.uuid().optional(),
    takeoffLineIds: z.array(z.uuid()).min(1).optional(),
  })).optional(),
});

interface BatchItem {
  supplier_id: string;
  contact_id: string;
  contact_name: string;
  contact_email: string;
  rfq_id: string;
  rfq_revision_id: string;
  rfq_reference: string;
  lot_ids: string[];
  takeoff_line_ids: string[];
  subject: string;
  body_text: string;
  content_sha256: string;
}

interface ApprovalRow {
  id: string;
  batch_version: number;
  batch_sha256: string;
  mailbox_id: string;
  mailbox_snapshot: ReturnType<typeof mailboxIdentity>;
}

const itemColumns = `supplier_id, contact_id, contact_name, contact_email, rfq_id, rfq_revision_id,
  rfq_reference, lot_ids, takeoff_line_ids, subject, body_text, content_sha256`;

const batchDigest = (runId: string, mailbox: Mailbox, items: BatchItem[]) =>
  canonicalHash({ runId, mailbox: mailboxIdentity(mailbox), items });

export async function prepareApprovalBatch(actor: Actor, runId: string, options: unknown = {}) {
  const parsed = batchOptions.safeParse(options);
  if (!parsed.success) throw invalid("Check the batch details");
  const { mailboxId, buyerNote, items: edits = [] } = parsed.data;
  const editBySupplier = new Map(edits.map((edit) => [edit.supplierId, edit]));
  if (editBySupplier.size !== edits.length) throw invalid("Edit each supplier only once");
  return withTx(async (tx) => {
    const { run, project } = await lockRun(tx, actor, runId);
    const { rows: [previous] } = await tx.query<ApprovalRow>(
      `select id, batch_version, batch_sha256, mailbox_id, mailbox_snapshot from sourcing_batch_approvals
        where org_id = $1 and run_id = $2 and status = 'draft'`,
      [actor.orgId, runId],
    );
    let selectedMailbox = mailboxId ?? previous?.mailbox_id;
    if (!selectedMailbox) {
      const { rows } = await tx.query(
        "select id from sourcing_mailboxes where org_id = $1 and enabled and provider = 'synthetic' limit 2",
        [actor.orgId],
      );
      if (rows.length !== 1) throw invalid("Choose an authorized sourcing mailbox");
      selectedMailbox = rows[0].id as string;
    }
    const { mailbox } = await lockSourcingMailbox(tx, actor.orgId, selectedMailbox);
    if (!mayUseMailbox(mailbox)) throw conflict("The sourcing mailbox is not authorized");
    const { rows: proposals } = await tx.query(
      `select q.*, s.name as supplier_name from sourcing_proposed_requests q
         join suppliers s on s.org_id = q.org_id and s.id = q.supplier_id
        where q.org_id = $1 and q.run_id = $2 order by q.supplier_id`,
      [actor.orgId, runId],
    );
    if (!proposals.length) throw conflict("There are no proposed requests to approve");
    if (edits.some((edit) => !proposals.some((p) => p.supplier_id === edit.supplierId))) {
      throw invalid("Only suppliers in the sourcing plan can be included");
    }
    const priorItems = previous
      ? (await tx.query<BatchItem>(
        `select ${itemColumns} from sourcing_batch_items where org_id = $1 and approval_id = $2`,
        [actor.orgId, previous.id],
      )).rows : [];
    const items: BatchItem[] = [];
    for (const proposal of proposals) {
      const edit = editBySupplier.get(proposal.supplier_id);
      const prior = priorItems.find((item) => item.supplier_id === proposal.supplier_id);
      const lineIds = [...new Set<string>(edit?.takeoffLineIds ?? prior?.takeoff_line_ids ?? proposal.takeoff_line_ids)];
      if (lineIds.some((line) => !proposal.takeoff_line_ids.includes(line))) {
        throw invalid("A supplier's request can only include lines proposed for that supplier");
      }
      let contactId: string = edit?.contactId ?? prior?.contact_id ?? proposal.contact_id;
      let { rows: [contact] } = await tx.query(
        `select name, email from supplier_contacts where org_id = $1 and supplier_id = $2 and id = $3 and not archived`,
        [actor.orgId, proposal.supplier_id, contactId],
      );
      if (!contact && !edit?.contactId) {
        const { rows: active } = await tx.query<PlanningContact>(
          `select id, name, email, rfq_default as "rfqDefault" from supplier_contacts
            where org_id = $1 and supplier_id = $2 and not archived order by id`, [actor.orgId, proposal.supplier_id],
        );
        const choice = chooseContact(active);
        if (!("contact" in choice)) {
          throw conflict(`${proposal.supplier_name} has no eligible RFQ contact. Add or designate an active contact before preparing the batch.`);
        }
        contactId = choice.contact.id;
        contact = choice.contact;
      }
      if (!contact || !z.email().safeParse(contact.email).success) throw invalid("Choose an active supplier contact with a valid email");
      const { rows: lines } = await tx.query<RfqOutputLine & { id: string; lot_id: string }>(
        `select l.id, sl.lot_id, l.item_ref as "itemRef", l.description, l.spec, l.quantity::text, l.unit, l.notes
           from takeoff_lines l join sourcing_lot_lines sl on sl.org_id = l.org_id and sl.takeoff_line_id = l.id
          where l.org_id = $1 and l.package_revision_id = $2 and l.selected and l.id = any($3::uuid[])
            and sl.run_id = $4 order by l.position, l.id`,
        [actor.orgId, run.package_revision_id, lineIds, runId],
      );
      if (lines.length !== lineIds.length) throw conflict("The request no longer matches the frozen scope");

      await tx.query(
        `insert into rfqs (org_id, package_id, supplier_id, reference, created_by)
         values ($1, $2, $3, $4, $5) on conflict (package_id, supplier_id) do nothing`,
        [actor.orgId, run.package_id, proposal.supplier_id, newReference(), actor.userId],
      );
      const { rows: [rfq] } = await tx.query(
        "select id, reference from rfqs where org_id = $1 and package_id = $2 and supplier_id = $3 for update",
        [actor.orgId, run.package_id, proposal.supplier_id],
      );
      const { rows: [latest] } = await tx.query(
        `select id, revision_no, status, buyer_note from rfq_revisions
          where org_id = $1 and rfq_id = $2 order by revision_no desc limit 1 for update`,
        [actor.orgId, rfq.id],
      );
      const draft = latest?.status === "draft" ? latest : null;
      const revisionNo = draft?.revision_no ?? (latest?.revision_no ?? 0) + 1;
      const outputInput = {
        reference: rfq.reference, revisionNo, buyerName: actor.displayName, buyerOrgName: actor.orgName,
        projectName: project.name, packageName: run.package_name, currency: run.currency,
        supplierName: proposal.supplier_name, recipientName: contact.name, recipientEmail: contact.email,
        needBy: run.need_by, deliveryBasis: run.delivery_basis, deliveryLocation: run.delivery_location,
        deliveryNotes: run.delivery_notes, respondBy: run.respond_by, buyerNote: buyerNote ?? draft?.buyer_note ?? null,
        lines: lines.map((line) => ({ ...line, quantity: trimDecimal(line.quantity) })),
      };
      const blockers = rfqBlockers(outputInput);
      if (Object.keys(blockers).length) throw invalid("The RFQ is incomplete", blockers);
      const output = renderRfq(outputInput);
      const subject = output.slice("Subject: ".length, output.indexOf("\n"));
      const bodyText = output.slice(output.indexOf("\n\n") + 2);
      const params = [
        actor.orgId, rfq.id, revisionNo, run.package_revision_id, contactId, contact.name, contact.email, run.need_by,
        run.delivery_basis, run.delivery_location, run.delivery_notes, run.respond_by, outputInput.buyerNote,
        output, sha256Hex(output), RFQ_GENERATOR_VERSION,
      ];
      const { rows: [revision] } = await tx.query(
        `insert into rfq_revisions (org_id, rfq_id, revision_no, package_revision_id, contact_id,
            recipient_name, recipient_email, need_by, delivery_basis, delivery_location, delivery_notes, respond_by,
            buyer_note, output_text, output_sha256, generator_version, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         on conflict (rfq_id, revision_no) do update set
           package_revision_id = excluded.package_revision_id, contact_id = excluded.contact_id,
           recipient_name = excluded.recipient_name, recipient_email = excluded.recipient_email,
           need_by = excluded.need_by, delivery_basis = excluded.delivery_basis,
           delivery_location = excluded.delivery_location, delivery_notes = excluded.delivery_notes,
           respond_by = excluded.respond_by, buyer_note = excluded.buyer_note, output_text = excluded.output_text,
           output_sha256 = excluded.output_sha256, generator_version = excluded.generator_version,
           lock_version = rfq_revisions.lock_version + 1, updated_at = now()
         returning id`,
        [...params, actor.userId],
      );
      await tx.query("delete from rfq_lines where org_id = $1 and rfq_revision_id = $2", [actor.orgId, revision.id]);
      await tx.query(
        `insert into rfq_lines (org_id, rfq_revision_id, takeoff_line_id, position, item_ref, description,
                                spec, quantity, unit, notes)
         select org_id, $2, id, position, item_ref, description, spec, quantity, unit, notes
           from takeoff_lines where org_id = $1 and id = any($3::uuid[])`,
        [actor.orgId, revision.id, lineIds],
      );
      items.push({
        supplier_id: proposal.supplier_id, contact_id: contactId, contact_name: contact.name, contact_email: contact.email,
        rfq_id: rfq.id, rfq_revision_id: revision.id, rfq_reference: rfq.reference,
        lot_ids: [...new Set(lines.map((line) => line.lot_id))], takeoff_line_ids: lines.map((line) => line.id),
        subject, body_text: bodyText, content_sha256: canonicalHash({ subject, bodyText }),
      });
    }
    const hash = batchDigest(runId, mailbox, items);
    const coverageWarningIds = (await coverageWarnings(tx, actor.orgId, runId)).map((w) => w.id);
    if (previous?.batch_sha256 === hash) return {
      approvalId: previous.id, batchVersion: previous.batch_version, batchSha256: hash, mailbox, items, coverageWarningIds,
    };
    if (previous) {
      await tx.query(
        `update sourcing_batch_approvals set status = 'invalidated', invalidated_reason = 'batch_edited', updated_at = now()
          where org_id = $1 and id = $2`, [actor.orgId, previous.id],
      );
    }
    const { rows: [approval] } = await tx.query(
      `insert into sourcing_batch_approvals (org_id, run_id, batch_version, batch_sha256, mailbox_id, mailbox_snapshot, created_by)
       select $1, $2, coalesce(max(batch_version), 0) + 1, $3, $4, $5, $6
         from sourcing_batch_approvals where org_id = $1 and run_id = $2
       returning id, batch_version`,
      [actor.orgId, runId, hash, mailbox.id, mailboxIdentity(mailbox), actor.userId],
    );
    for (const i of items) {
      await tx.query(
        `insert into sourcing_batch_items (org_id, approval_id, ${itemColumns})
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [actor.orgId, approval.id, i.supplier_id, i.contact_id, i.contact_name, i.contact_email, i.rfq_id, i.rfq_revision_id,
          i.rfq_reference, i.lot_ids, i.takeoff_line_ids, i.subject, i.body_text, i.content_sha256],
      );
    }
    await recordAudit(tx, actor, {
      eventType: "sourcing.batch_prepared", entityType: "sourcing_batch_approval", entityId: approval.id,
      projectId: project.id, packageId: run.package_id,
      metadata: { runId, batchVersion: approval.batch_version, sha256: hash, replacedApprovalId: previous?.id },
    });
    return { approvalId: approval.id, batchVersion: approval.batch_version, batchSha256: hash, mailbox, items, coverageWarningIds };
  });
}

/** Locks the runs whose pending batch sends to this contact, before the contact row, matching approval's lock order. */
export async function lockRunsPendingOnContact(tx: pg.PoolClient, orgId: string, contactId: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    `select r.id from sourcing_runs r
      where r.org_id = $1 and r.status = 'needs_batch_approval' and exists (
        select 1 from sourcing_batch_approvals a join sourcing_batch_items i on i.org_id = a.org_id and i.approval_id = a.id
         where a.org_id = r.org_id and a.run_id = r.id and a.status = 'draft' and i.contact_id = $2)
      order by r.id for update of r`, [orgId, contactId],
  );
  return rows.map((r) => r.id);
}

/** An archived recipient invalidates the pending batch; a replacement needs a newly eligible contact and fresh approval. */
export async function invalidateBatchesForArchivedContact(tx: pg.PoolClient, actor: Actor, contactId: string, runIds: string[]) {
  if (!runIds.length) return [];
  const { rows } = await tx.query<{ id: string; run_id: string; supplier_id: string; supplier_name: string; contact_name: string; contact_email: string }>(
    `update sourcing_batch_approvals a set status = 'invalidated', invalidated_reason = 'contact_archived', updated_at = now()
       from sourcing_batch_items i join suppliers s on s.org_id = i.org_id and s.id = i.supplier_id
      where a.org_id = $1 and a.run_id = any($2::uuid[]) and a.status = 'draft'
        and i.org_id = a.org_id and i.approval_id = a.id and i.contact_id = $3
      returning a.id, a.run_id, i.supplier_id, s.name as supplier_name, i.contact_name, i.contact_email`,
    [actor.orgId, runIds, contactId],
  );
  for (const r of rows) {
    await tx.query(
      `insert into sourcing_run_exceptions (org_id, run_id, kind, severity, message, detail)
       values ($1, $2, 'contact_archived', 'blocking', $3, $4)`,
      [actor.orgId, r.run_id,
        `${r.supplier_name}: recipient ${r.contact_name} was archived, so the pending batch was withdrawn. Nothing was sent. Add or designate an active contact, then review and approve the new batch.`,
        JSON.stringify({ approvalId: r.id, supplierId: r.supplier_id, contactId, contactEmail: r.contact_email })],
    );
    await recordAudit(tx, actor, {
      eventType: "sourcing.batch_invalidated", entityType: "sourcing_batch_approval", entityId: r.id,
      metadata: { runId: r.run_id, reason: "contact_archived", supplierId: r.supplier_id, contactId },
    });
  }
  return rows;
}

/**
 * Thin coverage is a warning, not a blocker: the lot is still in the batch. The approver must
 * acknowledge exactly the current warnings, so an acceptance is recorded only with the approval it qualifies.
 */
async function coverageWarnings(tx: pg.PoolClient, orgId: string, runId: string) {
  const { rows } = await tx.query<{ id: string; lotNo: number; categoryName: string }>(
    `select e.id::text as id, l.lot_no as "lotNo", l.category_name as "categoryName"
       from sourcing_run_exceptions e join sourcing_lots l on l.org_id = e.org_id and l.id = e.lot_id
      where e.org_id = $1 and e.run_id = $2 and e.kind = 'thin_coverage' order by l.lot_no`,
    [orgId, runId],
  );
  return rows;
}

async function checkCoverageAcknowledgements(tx: pg.PoolClient, orgId: string, runId: string, acknowledged: string[]) {
  const rows = await coverageWarnings(tx, orgId, runId);
  const current = rows.map((r) => r.id).sort();
  const given = [...new Set(acknowledged)].sort();
  if (given.length !== acknowledged.length || canonicalHash(given) !== canonicalHash(current)) {
    throw conflict(given.length < current.length
      ? "Accept each single-source lot before approving"
      : "The coverage warnings have changed; review them before approving");
  }
  return rows;
}

export async function approveBatch(
  actor: Actor, runId: string,
  input: { approvalId: string; expectedBatchSha256: string; mailboxId: string; acknowledgedWarningIds?: string[] },
) {
  return withTx(async (tx) => {
    const { run, project } = await lockRun(tx, actor, runId);
    if (!isUuid(input.approvalId)) throw conflict("This batch is no longer current");
    const { rows: [approval] } = await tx.query<ApprovalRow>(
      `select id, batch_version, batch_sha256, mailbox_id, mailbox_snapshot from sourcing_batch_approvals
        where org_id = $1 and run_id = $2 and id = $3 and status = 'draft' for update`,
      [actor.orgId, runId, input.approvalId],
    );
    if (!approval || approval.batch_sha256 !== input.expectedBatchSha256 || approval.mailbox_id !== input.mailboxId) {
      throw conflict("The batch has changed; review the current batch before approving");
    }
    const { mailbox } = await lockSourcingMailbox(tx, actor.orgId, input.mailboxId);
    if (!mayUseMailbox(mailbox)) throw conflict("The sourcing mailbox is not authorized");
    const { rows: items } = await tx.query<BatchItem>(
      `select ${itemColumns} from sourcing_batch_items where org_id = $1 and approval_id = $2 order by supplier_id`,
      [actor.orgId, approval.id],
    );
    if (!items.length || batchDigest(runId, mailbox, items) !== approval.batch_sha256) {
      throw conflict("The batch has changed; review the current batch before approving");
    }
    const acknowledged = await checkCoverageAcknowledgements(tx, actor.orgId, runId, input.acknowledgedWarningIds ?? []);
    for (const i of items) {
      await tx.query("select id from rfqs where org_id = $1 and id = $2 for update", [actor.orgId, i.rfq_id]);
      const { rows: [draft] } = await tx.query(
        "select * from rfq_revisions where org_id = $1 and id = $2 and status = 'draft' for update",
        [actor.orgId, i.rfq_revision_id],
      );
      const { rows: [contact] } = await tx.query(
        `select name, email from supplier_contacts where org_id = $1 and id = $2 and supplier_id = $3
          and not archived for share`, [actor.orgId, i.contact_id, i.supplier_id],
      );
      const { rows: draftLines } = await tx.query(
        "select takeoff_line_id from rfq_lines where org_id = $1 and rfq_revision_id = $2 order by position",
        [actor.orgId, i.rfq_revision_id],
      );
      const [headers, ...body] = draft?.output_text?.split("\n\n") ?? [];
      if (!draft || draft.package_revision_id !== run.package_revision_id || draft.contact_id !== i.contact_id
        || draft.recipient_email !== i.contact_email || draft.recipient_name !== i.contact_name
        || contact?.email !== i.contact_email || contact?.name !== i.contact_name
        || headers?.split("\n")[0] !== "Subject: " + i.subject || body.join("\n\n") !== i.body_text
        || canonicalHash(draftLines.map((line) => line.takeoff_line_id)) !== canonicalHash(i.takeoff_line_ids)) {
        throw conflict("An RFQ or recipient has changed; prepare and review the batch again");
      }
      await tx.query(
        `update rfq_revisions set status = 'superseded', updated_at = now()
          where org_id = $1 and rfq_id = $2 and status = 'marked_sent'`, [actor.orgId, i.rfq_id],
      );
      await tx.query(
        `update rfq_revisions set status = 'marked_sent', lock_version = lock_version + 1, updated_at = now()
          where org_id = $1 and id = $2`, [actor.orgId, i.rfq_revision_id],
      );
    }
    await tx.query(
      `update sourcing_batch_approvals set status = 'approved', approved_by = $3, approved_at = now(), updated_at = now()
        where org_id = $1 and id = $2`, [actor.orgId, approval.id, actor.userId],
    );
    await tx.query(
      `insert into outbound_messages (org_id, run_id, approval_id, batch_item_id, mailbox_id, rfq_id, rfq_revision_id,
            supplier_id, idempotency_key, recipient_name, recipient_email, subject, body_text, content_sha256, rfq_reference, provider)
       select org_id, $2, approval_id, id, $4, rfq_id, rfq_revision_id, supplier_id,
              'sourcing-rfq:' || id::text, contact_name, contact_email, subject, body_text, content_sha256, rfq_reference, $5
         from sourcing_batch_items where org_id = $1 and approval_id = $3`,
      [actor.orgId, runId, approval.id, mailbox.id, mailbox.provider],
    );
    await tx.query(
      `insert into sourcing_rfq_tracking (org_id, run_id, rfq_id, status)
       select org_id, $2, rfq_id, 'awaiting_reply' from sourcing_batch_items where org_id = $1 and approval_id = $3`,
      [actor.orgId, runId, approval.id],
    );
    await tx.query("update sourcing_runs set status = 'dispatching', updated_at = now() where org_id = $1 and id = $2",
      [actor.orgId, runId]);
    const job = await enqueueJob(tx, {
      orgId: actor.orgId, runId, kind: "dispatch_outbox", idempotencyKey: "dispatch-outbox:" + approval.id,
    });
    for (const warning of acknowledged) {
      await tx.query(
        `insert into sourcing_run_events (org_id, run_id, from_status, to_status, actor_kind, actor_user_id, job_id, reason)
         values ($1,$2,'needs_batch_approval','needs_batch_approval','user',$3,$4,$5)`,
        [actor.orgId, runId, actor.userId, job.id, `Accepted thin coverage with this approval: lot ${warning.lotNo} (${warning.categoryName}), warning ${warning.id}`],
      );
    }
    await tx.query(
      `insert into sourcing_run_events (org_id, run_id, from_status, to_status, actor_kind, actor_user_id, job_id, reason)
       values ($1,$2,'needs_batch_approval','dispatching','user',$3,$4,'batch_approved')`,
      [actor.orgId, runId, actor.userId, job.id],
    );
    await recordAudit(tx, actor, {
      eventType: "sourcing.batch_approved", entityType: "sourcing_batch_approval", entityId: approval.id,
      projectId: project.id, packageId: run.package_id,
      metadata: { runId, batchVersion: approval.batch_version, sha256: approval.batch_sha256, jobId: job.id,
        acknowledgedWarnings: acknowledged.map((w) => ({ exceptionId: w.id, kind: "thin_coverage", lotNo: w.lotNo })) },
    });
    return { approvalId: approval.id, jobId: job.id, queuedCount: items.length };
  });
}
