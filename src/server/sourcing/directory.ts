/**
 * The contractor's routing knowledge: material categories with match terms,
 * and per-supplier capabilities, service areas, preferences and RFQ contacts.
 * Imported as one document so an admin (or a fixture) can load it atomically.
 */
import { z } from "zod";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { withTx } from "../db/pool";
import { AppError, invalid } from "../errors";
import { fieldErrorsFrom } from "../validation";
import { normalizeText } from "./planner";

const term = z
  .string()
  .transform(normalizeText)
  .refine((t) => t.length >= 1 && t.length <= 100, "Each term needs 1 to 100 letters or digits");
const postalPrefix = z
  .string()
  .transform((v) => v.replace(/\s+/g, "").toUpperCase())
  .refine((v) => /^[0-9A-Z]{1,10}$/.test(v), "A postal prefix is 1 to 10 letters or digits");

const directorySchema = z.object({
  categories: z
    .array(
      z.object({
        code: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use lower-case letters, digits, dots, dashes or underscores"),
        name: z.string().trim().min(1).max(200),
        terms: z.array(term).min(1, "Give each category at least one match term").max(200),
      }),
    )
    .max(200),
  suppliers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        contacts: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(200),
              email: z.email("Enter a valid email").max(320),
              rfqDefault: z.boolean().default(false),
            }),
          )
          .max(50)
          .refine((c) => c.filter((x) => x.rfqDefault).length <= 1, "Mark at most one contact as the RFQ contact")
          .default([]),
        capabilities: z
          .array(z.object({ category: z.string().trim(), excludedTerms: z.array(term).max(100).default([]) }))
          .max(200)
          .default([]),
        servicePostalPrefixes: z.array(postalPrefix).max(500).default([]),
        preferences: z
          .array(
            z.object({
              category: z.string().trim().nullable().default(null),
              preference: z.enum(["preferred", "do_not_use"]),
              reason: z.string().trim().min(1).max(500),
            }),
          )
          .max(200)
          .default([]),
      }),
    )
    .max(2000),
});

export type SupplierDirectory = z.input<typeof directorySchema>;

export interface DirectoryImportResult {
  categories: number;
  suppliers: number;
  suppliersCreated: number;
  contactsCreated: number;
}

/** Held exclusively by directory imports and shared by planning, so a plan never reads half an import. */
export const directoryLockKey = (orgId: string) => `supplier-directory:${orgId}`;

/**
 * Upserts categories by code and suppliers by name. For each listed supplier,
 * capabilities, service areas and preferences are replaced; contacts are
 * added by email and never deleted. Admin only. Running plans are unaffected:
 * each run pinned the facts it used.
 */
export async function importSupplierDirectory(actor: Actor, input: unknown): Promise<DirectoryImportResult> {
  if (actor.role !== "admin") throw new AppError("forbidden", "Only an admin can change supplier routing data");
  const parsed = directorySchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the supplier directory", fieldErrorsFrom(parsed.error));
  const d = parsed.data;
  const codes = new Set<string>();
  for (const c of d.categories) {
    if (codes.has(c.code)) throw invalid(`Category ${c.code} is listed twice`);
    codes.add(c.code);
  }
  const names = new Set<string>();
  for (const s of d.suppliers) {
    const key = s.name.toLowerCase();
    if (names.has(key)) throw invalid(`Supplier ${s.name} is listed twice`);
    names.add(key);
  }

  return withTx(async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [directoryLockKey(actor.orgId)]);
    const categoryIds = new Map<string, string>();
    for (const c of d.categories) {
      const { rows } = await tx.query(
        `insert into material_categories (org_id, code, name, created_by) values ($1, $2, $3, $4)
         on conflict (org_id, code) do update set name = excluded.name, archived = false, updated_at = now()
         returning id`,
        [actor.orgId, c.code, c.name, actor.userId],
      );
      const id: string = rows[0].id;
      categoryIds.set(c.code, id);
      await tx.query(`delete from category_match_terms where org_id = $1 and category_id = $2`, [actor.orgId, id]);
      await tx.query(
        `insert into category_match_terms (org_id, category_id, term, created_by)
         select $1, $2, t, $3 from unnest($4::text[]) as t on conflict do nothing`,
        [actor.orgId, id, actor.userId, [...new Set(c.terms)]],
      );
    }
    const categoryId = async (code: string, where: string): Promise<string> => {
      const known = categoryIds.get(code);
      if (known) return known;
      const { rows } = await tx.query(
        `select id from material_categories where org_id = $1 and code = $2 and not archived`,
        [actor.orgId, code],
      );
      if (!rows[0]) throw invalid(`${where} refers to unknown category ${code}`);
      categoryIds.set(code, rows[0].id);
      return rows[0].id;
    };

    let suppliersCreated = 0;
    let contactsCreated = 0;
    for (const s of d.suppliers) {
      let { rows } = await tx.query(`select id from suppliers where org_id = $1 and lower(btrim(name)) = lower($2)`, [
        actor.orgId,
        s.name,
      ]);
      if (!rows[0]) {
        ({ rows } = await tx.query(`insert into suppliers (org_id, name, created_by) values ($1, $2, $3) returning id`, [
          actor.orgId,
          s.name,
          actor.userId,
        ]));
        suppliersCreated++;
      }
      const supplierId: string = rows[0].id;

      if (s.contacts.some((c) => c.rfqDefault)) {
        await tx.query(`update supplier_contacts set rfq_default = false, updated_at = now() where org_id = $1 and supplier_id = $2 and rfq_default`, [
          actor.orgId,
          supplierId,
        ]);
      }
      for (const c of s.contacts) {
        const existing = await tx.query(
          `select id from supplier_contacts where org_id = $1 and supplier_id = $2 and lower(email) = lower($3) and not archived
            order by created_at, id limit 1`,
          [actor.orgId, supplierId, c.email],
        );
        if (existing.rows[0]) {
          if (c.rfqDefault) {
            await tx.query(`update supplier_contacts set rfq_default = true, updated_at = now() where org_id = $1 and id = $2`, [
              actor.orgId,
              existing.rows[0].id,
            ]);
          }
        } else {
          await tx.query(
            `insert into supplier_contacts (org_id, supplier_id, name, email, rfq_default, created_by)
             values ($1, $2, $3, $4, $5, $6)`,
            [actor.orgId, supplierId, c.name, c.email, c.rfqDefault, actor.userId],
          );
          contactsCreated++;
        }
      }

      await tx.query(`delete from supplier_capabilities where org_id = $1 and supplier_id = $2`, [actor.orgId, supplierId]);
      for (const cap of s.capabilities) {
        await tx.query(
          `insert into supplier_capabilities (org_id, supplier_id, category_id, excluded_terms, created_by)
           values ($1, $2, $3, $4, $5)
           on conflict (supplier_id, category_id) do update set excluded_terms = excluded.excluded_terms`,
          [actor.orgId, supplierId, await categoryId(cap.category, s.name), [...new Set(cap.excludedTerms)].sort(), actor.userId],
        );
      }
      await tx.query(`delete from supplier_service_areas where org_id = $1 and supplier_id = $2`, [actor.orgId, supplierId]);
      await tx.query(
        `insert into supplier_service_areas (org_id, supplier_id, postal_prefix, created_by)
         select $1, $2, p, $3 from unnest($4::text[]) as p on conflict do nothing`,
        [actor.orgId, supplierId, actor.userId, s.servicePostalPrefixes],
      );
      await tx.query(`delete from supplier_preferences where org_id = $1 and supplier_id = $2`, [actor.orgId, supplierId]);
      const seenScopes = new Set<string>();
      for (const p of s.preferences) {
        const scope = p.category === null ? null : await categoryId(p.category, s.name);
        if (seenScopes.has(scope ?? "")) throw invalid(`${s.name} has two preferences for the same scope`);
        seenScopes.add(scope ?? "");
        await tx.query(
          `insert into supplier_preferences (org_id, supplier_id, category_id, preference, reason, created_by)
           values ($1, $2, $3, $4, $5, $6)`,
          [actor.orgId, supplierId, scope, p.preference, p.reason, actor.userId],
        );
      }
    }
    const result = { categories: d.categories.length, suppliers: d.suppliers.length, suppliersCreated, contactsCreated };
    await recordAudit(tx, actor, {
      eventType: "supplier_directory.imported",
      entityType: "org",
      entityId: actor.orgId,
      metadata: result,
    });
    return result;
  });
}
