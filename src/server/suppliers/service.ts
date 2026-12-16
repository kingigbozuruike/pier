import { z } from "zod";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, isUniqueViolation, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { invalidateBatchesForArchivedContact, lockRunsPendingOnContact } from "../sourcing/approval";
import { fieldErrorsFrom } from "../validation";

export interface ContactView {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  roleTitle: string | null;
  archived: boolean;
}

export interface SupplierView {
  id: string;
  name: string;
  notes: string | null;
  contacts: ContactView[];
}

/** Suppliers and contacts are scoped to the buyer's org, not to a project. */
export async function listSuppliers(actor: Actor): Promise<SupplierView[]> {
  const db = getPool();
  const { rows: suppliers } = await db.query(
    `select id, name, notes from suppliers where org_id = $1 order by lower(name), id`,
    [actor.orgId],
  );
  const { rows: contacts } = await db.query(
    `select id, supplier_id, name, email, phone, role_title, archived
       from supplier_contacts where org_id = $1 order by archived, lower(name), id`,
    [actor.orgId],
  );
  return suppliers.map((s) => ({
    id: s.id,
    name: s.name,
    notes: s.notes,
    contacts: contacts
      .filter((c) => c.supplier_id === s.id)
      .map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone,
        roleTitle: c.role_title,
        archived: c.archived,
      })),
  }));
}

export async function requireSupplier(db: Db, actor: Actor, supplierId: string): Promise<{ id: string; name: string }> {
  if (!isUuid(supplierId)) throw notFound("Supplier");
  const { rows } = await db.query(`select id, name from suppliers where org_id = $1 and id = $2`, [
    actor.orgId,
    supplierId,
  ]);
  if (!rows[0]) throw notFound("Supplier");
  return rows[0];
}

const optionalText = (max: number, message: string) =>
  z
    .string()
    .trim()
    .max(max, message)
    .nullish()
    .transform((v) => (v ? v : null));

const supplierSchema = z.object({
  name: z.string().trim().min(1, "Enter the supplier name").max(200, "Keep the name under 200 characters"),
  notes: optionalText(2000, "Keep the notes under 2000 characters"),
});

export async function createSupplier(actor: Actor, input: unknown): Promise<{ id: string }> {
  const parsed = supplierSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the supplier details", fieldErrorsFrom(parsed.error));
  return withTx(async (tx) => {
    let id: string;
    try {
      const { rows } = await tx.query(
        `insert into suppliers (org_id, name, notes, created_by) values ($1, $2, $3, $4) returning id`,
        [actor.orgId, parsed.data.name, parsed.data.notes, actor.userId],
      );
      id = rows[0].id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw invalid("Check the supplier details", { name: "You already have a supplier with this name" });
      }
      throw error;
    }
    await recordAudit(tx, actor, { eventType: "supplier.created", entityType: "supplier", entityId: id });
    return { id };
  });
}

const contactSchema = z.object({
  name: z.string().trim().min(1, "Enter the contact's name").max(200, "Keep the name under 200 characters"),
  // One mailbox only: the RFQ is addressed to exactly this person.
  email: z
    .string()
    .trim()
    .max(320, "Keep the email under 320 characters")
    .regex(/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/, "Enter one email address, like name@supplier.com"),
  phone: optionalText(50, "Keep the phone number under 50 characters"),
  roleTitle: optionalText(200, "Keep the role under 200 characters"),
});

/**
 * saveContact: adds a contact to a supplier, or updates one when contactId is
 * given. RFQs already generated keep the recipient they were written for.
 */
export async function saveContact(
  actor: Actor,
  supplierId: string,
  contactId: string | null,
  input: unknown,
): Promise<{ id: string }> {
  const parsed = contactSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the contact details", fieldErrorsFrom(parsed.error));
  const d = parsed.data;
  return withTx(async (tx) => {
    const supplier = await requireSupplier(tx, actor, supplierId);
    let id: string;
    if (contactId === null) {
      const { rows } = await tx.query(
        `insert into supplier_contacts (org_id, supplier_id, name, email, phone, role_title, created_by)
         values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [actor.orgId, supplier.id, d.name, d.email, d.phone, d.roleTitle, actor.userId],
      );
      id = rows[0].id;
    } else {
      if (!isUuid(contactId)) throw notFound("Contact");
      const { rows } = await tx.query(
        `update supplier_contacts set name = $4, email = $5, phone = $6, role_title = $7, updated_at = now()
          where org_id = $1 and supplier_id = $2 and id = $3 returning id`,
        [actor.orgId, supplier.id, contactId, d.name, d.email, d.phone, d.roleTitle],
      );
      if (!rows[0]) throw notFound("Contact");
      id = rows[0].id;
    }
    await recordAudit(tx, actor, {
      eventType: contactId === null ? "supplier_contact.created" : "supplier_contact.updated",
      entityType: "supplier_contact",
      entityId: id,
      metadata: { supplierId: supplier.id },
    });
    return { id };
  });
}

/** Archived contacts cannot be chosen for new RFQs. Nothing is deleted. */
export async function setContactArchived(actor: Actor, contactId: string, archived: boolean): Promise<void> {
  if (!isUuid(contactId)) throw notFound("Contact");
  await withTx(async (tx) => {
    const pendingRuns = archived ? await lockRunsPendingOnContact(tx, actor.orgId, contactId) : [];
    const { rows } = await tx.query(
      `update supplier_contacts set archived = $3, updated_at = now() where org_id = $1 and id = $2 returning id`,
      [actor.orgId, contactId, archived],
    );
    if (!rows[0]) throw notFound("Contact");
    if (archived) {
      await invalidateBatchesForArchivedContact(tx, actor, contactId, pendingRuns);
      const { rows: inUse } = await tx.query(
        `select 1 from rfq_revisions v where v.org_id = $1 and v.contact_id = $2 and v.status = 'draft' and v.output_text is not null
            and not exists (select 1 from sourcing_batch_items i join sourcing_batch_approvals a on a.org_id = i.org_id and a.id = i.approval_id
                             where i.org_id = v.org_id and i.rfq_revision_id = v.id and a.status = 'invalidated')
          limit 1`,
        [actor.orgId, contactId],
      );
      if (inUse.length > 0) {
        throw conflict("This contact is the recipient of an RFQ that is ready to send. Mark it sent or reopen it first.");
      }
    }
    await recordAudit(tx, actor, {
      eventType: archived ? "supplier_contact.archived" : "supplier_contact.restored",
      entityType: "supplier_contact",
      entityId: contactId,
    });
  });
}
