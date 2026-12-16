import { createHash, randomInt } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { requirePackage, type PackageRef } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { isCalendarDate } from "../dates";
import { getPool, isUniqueViolation, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound, stale } from "../errors";
import { DELIVERY_BASES, type DeliveryBasis } from "../packages/options";
import { trimDecimal } from "../packages/service";
import { requireSupplier } from "../suppliers/service";
import { fieldErrorsFrom } from "../validation";
import { RFQ_GENERATOR_VERSION, renderRfq, rfqBlockers, type RfqOutputInput } from "./output";

export type RfqRevisionStatus = "draft" | "marked_sent" | "superseded";

export interface RfqSummary {
  id: string;
  reference: string;
  supplierId: string;
  supplierName: string;
  revisionNo: number;
  status: RfqRevisionStatus;
  /** A draft whose exact wording is fixed and can be copied or downloaded. */
  finalised: boolean;
  lineCount: number;
  sent: { revisionNo: number; statedSentAt: Date; recipientName: string; source: "manual" | "provider" } | null;
  outboundStatus: "queued" | "sending" | "provider_accepted" | "uncertain" | "bounced" | "failed" | "replied" | null;
}

export interface RfqLineOption {
  takeoffLineId: string;
  position: number;
  itemRef: string | null;
  description: string;
  spec: string | null;
  quantity: string;
  unit: string;
  notes: string | null;
  included: boolean;
}

export interface RfqView {
  id: string;
  reference: string;
  pkg: PackageRef;
  supplier: { id: string; name: string };
  revision: {
    id: string;
    revisionNo: number;
    status: RfqRevisionStatus;
    lockVersion: number;
    contactId: string | null;
    needBy: string | null;
    deliveryBasis: DeliveryBasis | null;
    deliveryLocation: string | null;
    deliveryNotes: string | null;
    respondBy: string | null;
    buyerNote: string | null;
    packageRevisionNo: number;
    updatedAt: Date;
  };
  isLatest: boolean;
  revisions: { revisionNo: number; status: RfqRevisionStatus }[];
  /** Newest reviewed scope of the package; differs from packageRevisionNo when this RFQ asks for older scope. */
  latestReviewedPackageRevisionNo: number;
  contacts: { id: string; name: string; email: string; roleTitle: string | null; archived: boolean }[];
  /** Every line of the pinned reviewed scope, with whether this supplier is asked for it. */
  lines: RfqLineOption[];
  /** What is still missing before the wording can be finalised. Empty when ready. */
  blockers: Record<string, string>;
  /** Draft with nothing missing: how the RFQ would read. Null while anything is missing. */
  previewText: string | null;
  /** The frozen wording, once finalised. This is exactly what copy and download give. */
  output: { text: string; sha256: string; recipientName: string; recipientEmail: string } | null;
  attestation: { statedSentAt: Date; recordedAt: Date; attestedByName: string; recipientName: string; recipientEmail: string } | null;
}

export async function requireRfq(db: Db, actor: Actor, rfqId: string) {
  if (!isUuid(rfqId)) throw notFound("RFQ");
  const { rows } = await db.query(
    `select r.id, r.reference, r.package_id, r.supplier_id, s.name as supplier_name
       from rfqs r join suppliers s on s.org_id = r.org_id and s.id = r.supplier_id
      where r.org_id = $1 and r.id = $2`,
    [actor.orgId, rfqId],
  );
  const row = rows[0];
  if (!row) throw notFound("RFQ");
  let pkg: PackageRef;
  try {
    pkg = await requirePackage(db, actor, row.package_id);
  } catch {
    throw notFound("RFQ");
  }
  return {
    id: row.id as string,
    reference: row.reference as string,
    supplier: { id: row.supplier_id as string, name: row.supplier_name as string },
    pkg,
  };
}

export async function listRfqs(actor: Actor, packageId: string): Promise<RfqSummary[]> {
  const db = getPool();
  const pkg = await requirePackage(db, actor, packageId);
  const { rows } = await db.query(
    `select r.id, r.reference, r.supplier_id, s.name as supplier_name,
            v.revision_no, v.status, v.output_text is not null as finalised,
            (select count(*)::int from rfq_lines l where l.org_id = v.org_id and l.rfq_revision_id = v.id) as line_count,
            sent.revision_no as sent_revision_no, sent.stated_sent_at, sent.recipient_name, sent.source,
            delivery.status as outbound_status
       from rfqs r
       join suppliers s on s.org_id = r.org_id and s.id = r.supplier_id
       join lateral (
         select * from rfq_revisions v where v.org_id = r.org_id and v.rfq_id = r.id
          order by v.revision_no desc limit 1) v on true
       left join lateral (
         select x.revision_no, coalesce(a.stated_sent_at, o.accepted_at) as stated_sent_at,
                coalesce(a.recipient_name, o.recipient_name) as recipient_name,
                case when a.id is not null then 'manual' else 'provider' end as source
           from rfq_revisions x
           left join rfq_sent_attestations a on a.org_id = x.org_id and a.rfq_revision_id = x.id
           left join outbound_messages o on o.org_id = x.org_id and o.rfq_revision_id = x.id
          where x.org_id = r.org_id and x.rfq_id = r.id and x.status = 'marked_sent'
            and coalesce(a.stated_sent_at, o.accepted_at) is not null) sent on true
       left join outbound_messages delivery on delivery.org_id = v.org_id and delivery.rfq_revision_id = v.id
      where r.org_id = $1 and r.package_id = $2
      order by lower(s.name), r.id`,
    [actor.orgId, pkg.id],
  );
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    revisionNo: r.revision_no,
    status: r.status,
    finalised: r.finalised,
    lineCount: r.line_count,
    sent: r.sent_revision_no
      ? { revisionNo: r.sent_revision_no, statedSentAt: r.stated_sent_at, recipientName: r.recipient_name, source: r.source }
      : null,
    outboundStatus: r.outbound_status,
  }));
}

const REFERENCE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // no 0/O, 1/I/L
export function newReference(): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)];
  return `RFQ-${out.slice(0, 4)}-${out.slice(4)}`;
}

async function latestReviewedRevision(db: Db, actor: Actor, packageId: string) {
  const { rows } = await db.query(
    `select id, revision_no, currency, need_by, delivery_basis, delivery_location, delivery_notes
       from package_revisions
      where org_id = $1 and package_id = $2 and status = 'reviewed'
      order by revision_no desc limit 1`,
    [actor.orgId, packageId],
  );
  return rows[0] ?? null;
}

/**
 * Copies into a draft RFQ the lines of `packageRevisionId` that are in scope.
 * With `keep`, only lines that are (or were copied from) one of those takeoff lines.
 * Values come from the reviewed scope, which cannot change afterwards.
 */
async function insertRfqLines(
  tx: pg.PoolClient,
  actor: Actor,
  rfqRevisionId: string,
  packageRevisionId: string,
  keep: string[] | null,
): Promise<number> {
  const { rowCount } = await tx.query(
    `with recursive chain (line_id, ancestor) as (
       select id, id from takeoff_lines
        where org_id = $1 and package_revision_id = $3 and selected
       union all
       select c.line_id, t.origin_line_id
         from chain c join takeoff_lines t on t.org_id = $1 and t.id = c.ancestor
        where t.origin_line_id is not null
     )
     insert into rfq_lines
       (org_id, rfq_revision_id, takeoff_line_id, position, item_ref, description, spec, quantity, unit, notes)
     select l.org_id, $2, l.id, l.position, l.item_ref, l.description, l.spec, l.quantity, l.unit, l.notes
       from takeoff_lines l
      where l.org_id = $1 and l.package_revision_id = $3 and l.selected
        and ($4::uuid[] is null
             or l.id in (select line_id from chain where ancestor = any($4::uuid[])))`,
    [actor.orgId, rfqRevisionId, packageRevisionId, keep],
  );
  return rowCount ?? 0;
}

/** Starts a draft RFQ for one supplier against the package's latest reviewed scope. */
export async function createRfq(actor: Actor, packageId: string, supplierId: string): Promise<{ id: string }> {
  return withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    let supplier: { id: string; name: string };
    try {
      supplier = await requireSupplier(tx, actor, supplierId);
    } catch {
      throw invalid("Choose a supplier", { supplierId: "Choose a supplier from the list" });
    }
    const scope = await latestReviewedRevision(tx, actor, pkg.id);
    if (!scope) throw conflict("Review and lock the package scope before preparing RFQs.");

    let rfqId: string | null = null;
    for (let attempt = 0; attempt < 5 && rfqId === null; attempt++) {
      await tx.query("savepoint rfq_insert");
      try {
        const { rows } = await tx.query(
          `insert into rfqs (org_id, package_id, supplier_id, reference, created_by)
           values ($1, $2, $3, $4, $5) returning id`,
          [actor.orgId, pkg.id, supplier.id, newReference(), actor.userId],
        );
        rfqId = rows[0].id;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        await tx.query("rollback to savepoint rfq_insert");
        if ((error as { constraint?: string }).constraint === "rfqs_package_id_supplier_id_key") {
          throw conflict("This supplier already has an RFQ for this package.");
        }
        // Otherwise the random reference collided; try another.
      }
    }
    if (rfqId === null) throw new Error("Could not allocate an RFQ reference");

    // The only active contact is the obvious recipient; with several the buyer chooses.
    const { rows: contacts } = await tx.query(
      `select id from supplier_contacts where org_id = $1 and supplier_id = $2 and not archived`,
      [actor.orgId, supplier.id],
    );
    const { rows } = await tx.query(
      `insert into rfq_revisions
         (org_id, rfq_id, revision_no, package_revision_id, contact_id, need_by, delivery_basis,
          delivery_location, delivery_notes, created_by)
       values ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [
        actor.orgId,
        rfqId,
        scope.id,
        contacts.length === 1 ? contacts[0].id : null,
        scope.need_by,
        scope.delivery_basis,
        scope.delivery_location,
        scope.delivery_notes,
        actor.userId,
      ],
    );
    await insertRfqLines(tx, actor, rows[0].id, scope.id, null);
    await recordAudit(tx, actor, {
      eventType: "rfq.created",
      entityType: "rfq",
      entityId: rfqId,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { supplierId: supplier.id, packageRevisionNo: scope.revision_no },
    });
    return { id: rfqId };
  });
}

const REVISION_SELECT = `v.id, v.revision_no, v.status, v.lock_version, v.package_revision_id, v.contact_id,
  v.recipient_name, v.recipient_email, v.need_by, v.delivery_basis, v.delivery_location, v.delivery_notes,
  v.respond_by, v.buyer_note, v.output_text, v.output_sha256, v.updated_at,
  pr.revision_no as package_revision_no, pr.currency`;

type RevisionRow = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function loadOutputInput(
  db: Db,
  actor: Actor,
  rfq: Awaited<ReturnType<typeof requireRfq>>,
  rev: RevisionRow,
): Promise<RfqOutputInput> {
  const { rows: lines } = await db.query(
    `select item_ref, description, spec, quantity::text as quantity, unit, notes
       from rfq_lines where org_id = $1 and rfq_revision_id = $2 order by position`,
    [actor.orgId, rev.id],
  );
  let recipient: { name: string; email: string } | null = null;
  if (rev.contact_id) {
    const { rows } = await db.query(
      `select name, email from supplier_contacts where org_id = $1 and id = $2 and supplier_id = $3 and not archived`,
      [actor.orgId, rev.contact_id, rfq.supplier.id],
    );
    recipient = rows[0] ?? null;
  }
  return {
    reference: rfq.reference,
    revisionNo: rev.revision_no,
    buyerName: actor.displayName,
    buyerOrgName: actor.orgName,
    projectName: rfq.pkg.project.name,
    packageName: rfq.pkg.name,
    currency: rev.currency,
    supplierName: rfq.supplier.name,
    recipientName: recipient?.name ?? null,
    recipientEmail: recipient?.email ?? null,
    needBy: rev.need_by,
    deliveryBasis: rev.delivery_basis,
    deliveryLocation: rev.delivery_location,
    deliveryNotes: rev.delivery_notes,
    respondBy: rev.respond_by,
    buyerNote: rev.buyer_note,
    lines: lines.map((l) => ({
      itemRef: l.item_ref,
      description: l.description,
      spec: l.spec,
      quantity: trimDecimal(l.quantity),
      unit: l.unit,
      notes: l.notes,
    })),
  };
}

/** The newest revision of an RFQ, or a specific one. Includes previewRfq: blockers and how it would read. */
export async function getRfqView(actor: Actor, rfqId: string, revisionNo?: number): Promise<RfqView> {
  const db = getPool();
  const rfq = await requireRfq(db, actor, rfqId);
  const { rows: revs } = await db.query(
    `select ${REVISION_SELECT}
       from rfq_revisions v
       join package_revisions pr on pr.org_id = v.org_id and pr.id = v.package_revision_id
      where v.org_id = $1 and v.rfq_id = $2 order by v.revision_no desc`,
    [actor.orgId, rfq.id],
  );
  const rev = revisionNo === undefined ? revs[0] : revs.find((r) => r.revision_no === revisionNo);
  if (!rev) throw notFound("RFQ revision");

  const { rows: lineRows } = await db.query(
    `select l.id, l.position, l.item_ref, l.description, l.spec, l.quantity::text as quantity, l.unit, l.notes,
            exists (select 1 from rfq_lines x
                     where x.org_id = l.org_id and x.rfq_revision_id = $3 and x.takeoff_line_id = l.id) as included
       from takeoff_lines l
      where l.org_id = $1 and l.package_revision_id = $2 and l.selected
      order by l.position`,
    [actor.orgId, rev.package_revision_id, rev.id],
  );
  const { rows: contacts } = await db.query(
    `select id, name, email, role_title, archived from supplier_contacts
      where org_id = $1 and supplier_id = $2 and (not archived or id = $3)
      order by lower(name), id`,
    [actor.orgId, rfq.supplier.id, rev.contact_id],
  );
  const scope = await latestReviewedRevision(db, actor, rfq.pkg.id);
  const { rows: attest } = await db.query(
    `select a.stated_sent_at, a.created_at, a.recipient_name, a.recipient_email, u.display_name
       from rfq_sent_attestations a join users u on u.id = a.attested_by
      where a.org_id = $1 and a.rfq_revision_id = $2`,
    [actor.orgId, rev.id],
  );

  let blockers: Record<string, string> = {};
  let previewText: string | null = null;
  if (rev.status === "draft" && rev.output_text === null) {
    const input = await loadOutputInput(db, actor, rfq, rev);
    blockers = rfqBlockers(input);
    if (Object.keys(blockers).length === 0) previewText = renderRfq(input);
  }
  return {
    id: rfq.id,
    reference: rfq.reference,
    pkg: rfq.pkg,
    supplier: rfq.supplier,
    revision: {
      id: rev.id,
      revisionNo: rev.revision_no,
      status: rev.status,
      lockVersion: rev.lock_version,
      contactId: rev.contact_id,
      needBy: rev.need_by,
      deliveryBasis: rev.delivery_basis,
      deliveryLocation: rev.delivery_location,
      deliveryNotes: rev.delivery_notes,
      respondBy: rev.respond_by,
      buyerNote: rev.buyer_note,
      packageRevisionNo: rev.package_revision_no,
      updatedAt: rev.updated_at,
    },
    isLatest: revs[0]!.revision_no === rev.revision_no,
    revisions: revs.map((r) => ({ revisionNo: r.revision_no, status: r.status })),
    latestReviewedPackageRevisionNo: scope?.revision_no ?? rev.package_revision_no,
    contacts: contacts.map((c) => ({ id: c.id, name: c.name, email: c.email, roleTitle: c.role_title, archived: c.archived })),
    lines: lineRows.map((l) => ({
      takeoffLineId: l.id,
      position: l.position,
      itemRef: l.item_ref,
      description: l.description,
      spec: l.spec,
      quantity: trimDecimal(l.quantity),
      unit: l.unit,
      notes: l.notes,
      included: l.included,
    })),
    blockers,
    previewText,
    output:
      rev.output_text === null
        ? null
        : { text: rev.output_text, sha256: rev.output_sha256, recipientName: rev.recipient_name, recipientEmail: rev.recipient_email },
    attestation: attest[0]
      ? {
          statedSentAt: attest[0].stated_sent_at,
          recordedAt: attest[0].created_at,
          attestedByName: attest[0].display_name,
          recipientName: attest[0].recipient_name,
          recipientEmail: attest[0].recipient_email,
        }
      : null,
  };
}

/**
 * Locks the RFQ's draft revision and checks the caller saw this revision at
 * this version, so a stale page cannot change or attest it.
 */
async function lockDraft(
  tx: pg.PoolClient,
  actor: Actor,
  rfqId: string,
  expected: { revisionNo: number; version: number },
): Promise<RevisionRow> {
  // Serialise all changes to one RFQ on its parent row.
  await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfqId]);
  const { rows } = await tx.query(
    `select ${REVISION_SELECT}
       from rfq_revisions v
       join package_revisions pr on pr.org_id = v.org_id and pr.id = v.package_revision_id
      where v.org_id = $1 and v.rfq_id = $2 and v.status = 'draft'`,
    [actor.orgId, rfqId],
  );
  const rev = rows[0];
  if (!rev) throw conflict("This RFQ revision was marked sent and is locked. Start a new revision to change it.");
  if (rev.revision_no !== expected.revisionNo || rev.lock_version !== expected.version) throw stale("This RFQ");
  return rev;
}

const blankToNull = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v === undefined || v === null || v === "" ? null : v));

const draftSchema = z.object({
  contactId: blankToNull,
  needBy: blankToNull.refine((v) => v === null || isCalendarDate(v), "Enter a valid date"),
  deliveryBasis: blankToNull.refine((v) => v === null || v in DELIVERY_BASES, "Choose a delivery basis from the list"),
  deliveryLocation: blankToNull.refine((v) => v === null || v.length <= 500, "Keep the location under 500 characters"),
  deliveryNotes: blankToNull.refine((v) => v === null || v.length <= 2000, "Keep the notes under 2000 characters"),
  respondBy: blankToNull.refine((v) => v === null || isCalendarDate(v), "Enter a valid date"),
  buyerNote: blankToNull.refine((v) => v === null || v.length <= 2000, "Keep the note under 2000 characters"),
  // Bounded by the pinned scope: every id must be one of its lines.
  lineIds: z.array(z.string()),
});

export interface Expected {
  revisionNo: number;
  version: number;
}

/** Saves the draft: recipient, delivery details, note and which lines this supplier is asked for. May be incomplete. */
export async function saveRfqDraft(actor: Actor, rfqId: string, expected: Expected, input: unknown): Promise<void> {
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the RFQ details", fieldErrorsFrom(parsed.error));
  const d = parsed.data;
  await withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    const rev = await lockDraft(tx, actor, rfq.id, expected);
    if (rev.output_text !== null) throw conflict("This RFQ is finalised. Reopen it to make changes.");
    if (d.contactId !== null) {
      const ok =
        isUuid(d.contactId) &&
        (
          await tx.query(
            `select 1 from supplier_contacts where org_id = $1 and supplier_id = $2 and id = $3 and (not archived or id = $4)`,
            [actor.orgId, rfq.supplier.id, d.contactId, rev.contact_id],
          )
        ).rows.length > 0;
      if (!ok) throw invalid("Check the RFQ details", { contactId: "Choose a contact at this supplier" });
    }
    const lineIds = [...new Set(d.lineIds)];
    if (!lineIds.every(isUuid)) throw invalid("Check the RFQ details", { lines: "Choose lines from the list" });
    const { rows: valid } = await tx.query(
      `select count(*)::int as n from takeoff_lines
        where org_id = $1 and package_revision_id = $2 and selected and id = any($3::uuid[])`,
      [actor.orgId, rev.package_revision_id, lineIds],
    );
    if (valid[0].n !== lineIds.length) throw invalid("Check the RFQ details", { lines: "Choose lines from the list" });

    await tx.query(
      `delete from rfq_lines where org_id = $1 and rfq_revision_id = $2 and takeoff_line_id <> all($3::uuid[])`,
      [actor.orgId, rev.id, lineIds],
    );
    const { rows: existing } = await tx.query(
      `select takeoff_line_id from rfq_lines where org_id = $1 and rfq_revision_id = $2`,
      [actor.orgId, rev.id],
    );
    const have = new Set(existing.map((r) => r.takeoff_line_id as string));
    const add = lineIds.filter((id) => !have.has(id));
    if (add.length > 0) await insertRfqLines(tx, actor, rev.id, rev.package_revision_id, add);
    await tx.query(
      `update rfq_revisions
          set contact_id = $3, need_by = $4, delivery_basis = $5, delivery_location = $6, delivery_notes = $7,
              respond_by = $8, buyer_note = $9, lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, rev.id, d.contactId, d.needBy, d.deliveryBasis, d.deliveryLocation, d.deliveryNotes, d.respondBy, d.buyerNote],
    );
    await recordAudit(tx, actor, {
      eventType: "rfq.draft_saved",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo: rev.revision_no, lineCount: lineIds.length },
    });
  });
}

/**
 * Fixes the exact wording of the draft and snapshots the recipient. Refused
 * while anything a supplier needs is missing. Copy, download and "mark sent"
 * all work from this stored text, so what is attested is what was shown.
 */
export async function finaliseRfq(actor: Actor, rfqId: string, expected: Expected): Promise<void> {
  await withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    const rev = await lockDraft(tx, actor, rfq.id, expected);
    if (rev.output_text !== null) return;
    // Archiving updates this row, so the two cannot pass each other: either the
    // archive sees the finalised draft, or this sees the archived contact.
    await tx.query(`select 1 from supplier_contacts where org_id = $1 and id = $2 for share`, [actor.orgId, rev.contact_id]);
    const input = await loadOutputInput(tx, actor, rfq, rev);
    const blockers = rfqBlockers(input);
    if (Object.keys(blockers).length > 0) throw invalid("This RFQ is not ready to finalise", blockers);
    const text = renderRfq(input);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    await tx.query(
      `update rfq_revisions
          set output_text = $3, output_sha256 = $4, generator_version = $5, recipient_name = $6, recipient_email = $7,
              lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, rev.id, text, sha256, RFQ_GENERATOR_VERSION, input.recipientName, input.recipientEmail],
    );
    await recordAudit(tx, actor, {
      eventType: "rfq.finalised",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo: rev.revision_no, sha256, generatorVersion: RFQ_GENERATOR_VERSION },
    });
  });
}

/** Discards the finalised wording of an unsent draft so it can be edited again. */
export async function reopenRfq(actor: Actor, rfqId: string, expected: Expected): Promise<void> {
  await withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    const rev = await lockDraft(tx, actor, rfq.id, expected);
    if (rev.output_text === null) return;
    await tx.query(
      `update rfq_revisions
          set output_text = null, output_sha256 = null, generator_version = null, recipient_name = null,
              recipient_email = null, lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, rev.id],
    );
    await recordAudit(tx, actor, {
      eventType: "rfq.reopened",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo: rev.revision_no },
    });
  });
}

/**
 * Points a draft at another reviewed scope. The delivery terms are one set: if
 * the buyer left all of them as the old scope had them, they follow the new
 * scope; if any was changed for this supplier, all of them stay as saved.
 */
async function moveToScope(tx: pg.PoolClient, actor: Actor, revisionId: string, scopeId: string): Promise<void> {
  const terms = ["need_by", "delivery_basis", "delivery_location", "delivery_notes"];
  const untouched = terms.map((c) => `v.${c} is not distinct from o.${c}`).join(" and ");
  await tx.query(
    `update rfq_revisions v
        set package_revision_id = n.id,
            ${terms.map((c) => `${c} = case when ${untouched} then n.${c} else v.${c} end`).join(", ")},
            updated_at = now()
       from package_revisions o, package_revisions n
      where v.org_id = $1 and v.id = $2
        and o.org_id = v.org_id and o.id = v.package_revision_id
        and n.org_id = v.org_id and n.id = $3`,
    [actor.orgId, revisionId, scopeId],
  );
}

/** Moves a draft onto the package's newest reviewed scope, keeping the lines that carried over. */
export async function updateRfqScope(actor: Actor, rfqId: string, expected: Expected): Promise<void> {
  await withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    const rev = await lockDraft(tx, actor, rfq.id, expected);
    if (rev.output_text !== null) throw conflict("This RFQ is finalised. Reopen it to make changes.");
    const scope = await latestReviewedRevision(tx, actor, rfq.pkg.id);
    if (!scope || scope.id === rev.package_revision_id) return;
    const { rows: old } = await tx.query(
      `delete from rfq_lines where org_id = $1 and rfq_revision_id = $2 returning takeoff_line_id`,
      [actor.orgId, rev.id],
    );
    await moveToScope(tx, actor, rev.id, scope.id);
    await tx.query(`update rfq_revisions set lock_version = lock_version + 1 where org_id = $1 and id = $2`, [
      actor.orgId,
      rev.id,
    ]);
    await insertRfqLines(tx, actor, rev.id, scope.id, old.map((r) => r.takeoff_line_id));
    await recordAudit(tx, actor, {
      eventType: "rfq.scope_updated",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo: rev.revision_no, packageRevisionNo: scope.revision_no },
    });
  });
}

export interface AttestResult {
  revisionNo: number;
  /** True when this revision was already marked sent; nothing new was recorded. */
  alreadyRecorded: boolean;
}

/**
 * attestSent: records the buyer's statement that they sent this finalised
 * revision themselves, outside Pier, and when. Pier sends nothing and this is
 * not proof of delivery. Repeating it for the same revision changes nothing.
 */
export async function attestSent(
  actor: Actor,
  rfqId: string,
  expected: Expected,
  input: { sentAt: Date; confirmed: boolean },
): Promise<AttestResult> {
  return withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfq.id]);
    const { rows: done } = await tx.query(
      `select 1 from rfq_revisions v
         join rfq_sent_attestations a on a.org_id = v.org_id and a.rfq_revision_id = v.id
        where v.org_id = $1 and v.rfq_id = $2 and v.revision_no = $3`,
      [actor.orgId, rfq.id, expected.revisionNo],
    );
    if (done.length > 0) return { revisionNo: expected.revisionNo, alreadyRecorded: true };

    const rev = await lockDraft(tx, actor, rfq.id, expected);
    if (rev.output_text === null) throw conflict("Finalise the RFQ before marking it sent.");
    const errors: Record<string, string> = {};
    if (Number.isNaN(input.sentAt.getTime())) errors.sentAt = "Enter the date and time you sent it";
    else if (input.sentAt.getTime() > Date.now() + 5 * 60_000) errors.sentAt = "The send time cannot be in the future";
    else if (input.sentAt.getTime() < new Date(rev.updated_at).getTime() - 60_000) {
      errors.sentAt = "The send time is before this wording was finalised";
    }
    if (!input.confirmed) errors.confirmed = "Confirm that you sent this RFQ yourself";
    if (Object.keys(errors).length > 0) throw invalid("Check the sent details", errors);

    // The revision the supplier had before is kept, marked superseded.
    await tx.query(
      `update rfq_revisions set status = 'superseded', updated_at = now()
        where org_id = $1 and rfq_id = $2 and status = 'marked_sent'`,
      [actor.orgId, rfq.id],
    );
    await tx.query(
      `update rfq_revisions set status = 'marked_sent', lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, rev.id],
    );
    const { rows } = await tx.query(
      `insert into rfq_sent_attestations (org_id, rfq_revision_id, attested_by, recipient_name, recipient_email, stated_sent_at)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [actor.orgId, rev.id, actor.userId, rev.recipient_name, rev.recipient_email, input.sentAt],
    );
    await recordAudit(tx, actor, {
      eventType: "rfq.marked_sent",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo: rev.revision_no, attestationId: rows[0].id, sha256: rev.output_sha256 },
    });
    return { revisionNo: rev.revision_no, alreadyRecorded: false };
  });
}

/**
 * Starts a new draft from the revision marked sent, on the package's newest
 * reviewed scope. The sent revision is not touched; it is superseded only when
 * the buyer marks the new one sent.
 */
export async function startRfqRevision(actor: Actor, rfqId: string): Promise<{ revisionNo: number }> {
  return withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfq.id]);
    const { rows } = await tx.query(
      `select * from rfq_revisions where org_id = $1 and rfq_id = $2 order by revision_no desc limit 1`,
      [actor.orgId, rfq.id],
    );
    const latest = rows[0];
    if (latest.status === "draft") throw conflict("This RFQ already has a draft revision open.");
    const scope = await latestReviewedRevision(tx, actor, rfq.pkg.id);
    const revisionNo: number = latest.revision_no + 1;
    const { rows: contact } = await tx.query(
      `select id from supplier_contacts where org_id = $1 and id = $2 and not archived`,
      [actor.orgId, latest.contact_id],
    );
    const inserted = await tx.query(
      `insert into rfq_revisions
         (org_id, rfq_id, revision_no, package_revision_id, contact_id, need_by, delivery_basis, delivery_location,
          delivery_notes, respond_by, buyer_note, created_by, lock_version)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
      [
        actor.orgId,
        rfq.id,
        revisionNo,
        latest.package_revision_id,
        contact[0]?.id ?? null,
        latest.need_by,
        latest.delivery_basis,
        latest.delivery_location,
        latest.delivery_notes,
        latest.respond_by,
        latest.buyer_note,
        actor.userId,
        latest.lock_version + 1,
      ],
    );
    await moveToScope(tx, actor, inserted.rows[0].id, scope.id);
    const { rows: old } = await tx.query(
      `select takeoff_line_id from rfq_lines where org_id = $1 and rfq_revision_id = $2`,
      [actor.orgId, latest.id],
    );
    await insertRfqLines(tx, actor, inserted.rows[0].id, scope.id, old.map((r) => r.takeoff_line_id));
    await recordAudit(tx, actor, {
      eventType: "rfq.revision_started",
      entityType: "rfq_revision",
      entityId: inserted.rows[0].id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo, fromRevisionNo: latest.revision_no, packageRevisionNo: scope.revision_no },
    });
    return { revisionNo };
  });
}

export interface RfqOutputFile {
  filename: string;
  text: string;
}

/**
 * copyOrDownload: returns the finalised wording of a revision and records that
 * the buyer took it. Only finalised or sent revisions have wording to take.
 */
export async function takeRfqOutput(
  actor: Actor,
  rfqId: string,
  revisionNo: number,
  how: "copy" | "download",
): Promise<RfqOutputFile> {
  return withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    const { rows } = await tx.query(
      `select id, output_text, output_sha256 from rfq_revisions where org_id = $1 and rfq_id = $2 and revision_no = $3`,
      [actor.orgId, rfq.id, revisionNo],
    );
    const rev = rows[0];
    if (!rev || rev.output_text === null) throw notFound("RFQ wording");
    await recordAudit(tx, actor, {
      eventType: how === "copy" ? "rfq.output_copied" : "rfq.output_downloaded",
      entityType: "rfq_revision",
      entityId: rev.id,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo, sha256: rev.output_sha256 },
    });
    return { filename: `${rfq.reference}-rev${revisionNo}.txt`, text: rev.output_text };
  });
}
