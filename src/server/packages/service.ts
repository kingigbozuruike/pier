import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { requirePackage, requireProject, type PackageRef } from "../access";
import type { Actor } from "../actor";
import { ARTIFACT_LIMITS, storeArtifact } from "../artifacts/service";
import { recordAudit } from "../audit";
import { isCalendarDate } from "../dates";
import { getPool, isUniqueViolation, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound, stale } from "../errors";
import type { ObjectStore } from "../storage/object-store";
import { CSV_PARSER_VERSION, parseCsv } from "../takeoff/csv";
import {
  FIELD_MAX,
  MAPPING_VERSION,
  findLookAlikes,
  isBlankRow,
  lineIssues,
  normalizedLineIssues,
  normalizeRow,
  parseQuantity,
  rowShapeOf,
  validateMapping,
  type ColumnMapping,
} from "../takeoff/lines";
import { fieldErrorsFrom } from "../validation";
import { CURRENCIES, DELIVERY_BASES, type DeliveryBasis } from "./options";

export interface PackageSummary {
  id: string;
  name: string;
  createdAt: Date;
  /** The revision a buyer would open: the draft if there is one, else the latest reviewed scope. */
  revisionNo: number;
  status: "draft" | "reviewed";
  hasReviewedScope: boolean;
  selectedLineCount: number;
}

export interface RevisionView {
  id: string;
  revisionNo: number;
  status: "draft" | "reviewed";
  currency: string | null;
  needBy: string | null;
  deliveryBasis: DeliveryBasis | null;
  deliveryLocation: string | null;
  deliveryNotes: string | null;
  lockVersion: number;
  reviewedAt: Date | null;
  reviewedByName: string | null;
}

export interface LineView {
  id: string;
  position: number;
  sourceRowNumber: number | null;
  sourceFilename: string | null;
  itemRef: string | null;
  description: string | null;
  spec: string | null;
  quantity: string | null;
  unit: string | null;
  notes: string | null;
  rawQuantity: string | null;
  selected: boolean;
  edited: boolean;
  issues: string[];
  /** Positions of other lines that look the same. A warning only; nothing is merged. */
  lookAlikePositions: number[];
  /** How many other lines look the same; can exceed the positions listed. */
  lookAlikeCount: number;
}

export interface ImportView {
  id: string;
  artifactId: string;
  filename: string;
  rowCount: number;
  blankRowCount: number | null;
  mapped: boolean;
  createdAt: Date;
  createdByName: string;
}

export interface PackageView {
  pkg: PackageRef;
  revision: RevisionView;
  /** True when this is the newest revision of the package. */
  isLatest: boolean;
  /** Reviewed revision numbers, newest first. */
  reviewedRevisionNos: number[];
  lines: LineView[];
  imports: ImportView[];
}

export async function listPackages(actor: Actor, projectId: string): Promise<PackageSummary[]> {
  const db = getPool();
  const project = await requireProject(db, actor, projectId);
  const { rows } = await db.query(
    `select p.id, p.name, p.created_at, r.revision_no, r.status,
            exists (select 1 from package_revisions x
                     where x.org_id = p.org_id and x.package_id = p.id and x.status = 'reviewed') as has_reviewed,
            (select count(*)::int from takeoff_lines l
              where l.org_id = p.org_id and l.package_revision_id = r.id and l.selected) as selected_count
       from packages p
       join lateral (
         select id, revision_no, status from package_revisions r
          where r.org_id = p.org_id and r.package_id = p.id
          order by revision_no desc limit 1) r on true
      where p.org_id = $1 and p.project_id = $2
      order by p.created_at desc, p.id`,
    [actor.orgId, project.id],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    revisionNo: r.revision_no,
    status: r.status,
    hasReviewedScope: r.has_reviewed,
    selectedLineCount: r.selected_count,
  }));
}

const createPackageSchema = z.object({
  name: z.string().trim().min(1, "Enter a package name").max(200, "Keep the name under 200 characters"),
});

export async function createPackage(actor: Actor, projectId: string, input: unknown): Promise<{ id: string }> {
  const parsed = createPackageSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the package details", fieldErrorsFrom(parsed.error));
  return withTx(async (tx) => {
    const project = await requireProject(tx, actor, projectId);
    return insertPackage(tx, actor, project.id, parsed.data.name);
  });
}

/** A new package with an empty draft revision 1. The caller has authorized the project. */
export async function insertPackage(tx: pg.PoolClient, actor: Actor, projectId: string, name: string): Promise<{ id: string }> {
  const { rows } = await tx.query(
    `insert into packages (org_id, project_id, name, created_by) values ($1, $2, $3, $4) returning id`,
    [actor.orgId, projectId, name, actor.userId],
  );
  const id: string = rows[0].id;
  await tx.query(
    `insert into package_revisions (org_id, package_id, revision_no, created_by) values ($1, $2, 1, $3)`,
    [actor.orgId, id, actor.userId],
  );
  await recordAudit(tx, actor, {
    eventType: "package.created",
    entityType: "package",
    entityId: id,
    projectId,
    packageId: id,
  });
  return { id };
}

const REVISION_COLUMNS = `r.id, r.revision_no, r.status, r.currency, r.need_by, r.delivery_basis, r.delivery_location,
  r.delivery_notes, r.lock_version, r.reviewed_at`;

function toRevision(row: Record<string, unknown>): RevisionView {
  return {
    id: row.id as string,
    revisionNo: row.revision_no as number,
    status: row.status as "draft" | "reviewed",
    currency: row.currency as string | null,
    needBy: row.need_by as string | null,
    deliveryBasis: row.delivery_basis as DeliveryBasis | null,
    deliveryLocation: row.delivery_location as string | null,
    deliveryNotes: row.delivery_notes as string | null,
    lockVersion: row.lock_version as number,
    reviewedAt: (row.reviewed_at as Date | null) ?? null,
    reviewedByName: (row.reviewed_by_name as string | null) ?? null,
  };
}

/** The newest revision (the draft if one is open), or a specific revision number. */
export async function getPackageView(actor: Actor, packageId: string, revisionNo?: number): Promise<PackageView> {
  const db = getPool();
  const pkg = await requirePackage(db, actor, packageId);
  const { rows: revisions } = await db.query(
    `select ${REVISION_COLUMNS}, u.display_name as reviewed_by_name
       from package_revisions r
       left join users u on u.id = r.reviewed_by
      where r.org_id = $1 and r.package_id = $2
      order by r.revision_no desc`,
    [actor.orgId, pkg.id],
  );
  const chosen = revisionNo === undefined ? revisions[0] : revisions.find((r) => r.revision_no === revisionNo);
  if (!chosen) throw notFound("Package revision");
  const revision = toRevision(chosen);

  const { rows: lineRows } = await db.query(
    `select l.id, l.position, l.source_row_number, a.original_filename as source_filename,
            l.item_ref, l.description, l.spec, l.quantity::text as quantity, l.unit, l.notes,
            l.raw_item_ref, l.raw_spec, l.raw_description, l.raw_quantity, l.raw_unit, l.source_shape_issue, l.selected,
            exists (select 1 from takeoff_line_edits e
                     where e.org_id = l.org_id and e.takeoff_line_id = l.id and e.field <> 'selected') as edited
       from takeoff_lines l
       left join csv_imports i on i.org_id = l.org_id and i.id = l.import_id
       left join artifacts a on a.org_id = i.org_id and a.id = i.artifact_id
      where l.org_id = $1 and l.package_revision_id = $2
      order by l.position`,
    [actor.orgId, revision.id],
  );
  const base = lineRows.map((r) => ({
    id: r.id as string,
    position: r.position as number,
    sourceRowNumber: r.source_row_number as number | null,
    sourceFilename: r.source_filename as string | null,
    itemRef: r.item_ref as string | null,
    description: r.description as string | null,
    spec: r.spec as string | null,
    quantity: r.quantity === null ? null : trimDecimal(r.quantity as string),
    unit: r.unit as string | null,
    notes: r.notes as string | null,
    rawQuantity: r.raw_quantity as string | null,
    selected: r.selected as boolean,
    edited: r.edited as boolean,
    issues: lineIssues({
      itemRef: r.item_ref,
      spec: r.spec,
      rawItemRef: r.raw_item_ref,
      rawSpec: r.raw_spec,
      description: r.description,
      quantity: r.quantity,
      unit: r.unit,
      rawDescription: r.raw_description,
      rawQuantity: r.raw_quantity,
      rawUnit: r.raw_unit,
      shapeIssue: r.source_shape_issue,
    }),
  }));
  const lookAlikes = findLookAlikes(base);
  const lines: LineView[] = base.map((l) => ({
    ...l,
    lookAlikePositions: lookAlikes.get(l.id)?.positions ?? [],
    lookAlikeCount: lookAlikes.get(l.id)?.count ?? 0,
  }));

  const { rows: importRows } = await db.query(
    `select i.id, i.artifact_id, a.original_filename, i.row_count, i.column_mapping is not null as mapped,
            i.created_at, u.display_name,
            (select count(*)::int from takeoff_lines l
              where l.org_id = i.org_id and l.import_id = i.id and l.origin_line_id is null) as line_count
       from csv_imports i
       join artifacts a on a.org_id = i.org_id and a.id = i.artifact_id
       join users u on u.id = i.created_by
      where i.org_id = $1 and i.package_id = $2
      order by i.created_at desc, i.id`,
    [actor.orgId, pkg.id],
  );
  const imports: ImportView[] = importRows.map((r) => ({
    id: r.id,
    artifactId: r.artifact_id,
    filename: r.original_filename,
    rowCount: r.row_count,
    blankRowCount: r.mapped ? r.row_count - r.line_count : null,
    mapped: r.mapped,
    createdAt: r.created_at,
    createdByName: r.display_name,
  }));
  return {
    pkg,
    revision,
    isLatest: revisions[0]!.revision_no === revision.revisionNo,
    reviewedRevisionNos: revisions.filter((r) => r.status === "reviewed").map((r) => r.revision_no),
    lines,
    imports,
  };
}

/** numeric(18,6) prints trailing zeros; show the shortest exact form. */
export function trimDecimal(value: string): string {
  return value.includes(".") ? value.replace(/0+$/, "").replace(/\.$/, "") : value;
}

/**
 * Locks the package's draft revision and checks the caller saw the current
 * version. Every draft mutation goes through here, so a stale page is rejected
 * instead of silently overwriting someone else's change.
 */
async function lockDraft(tx: pg.PoolClient, actor: Actor, pkg: PackageRef, expectedVersion: number) {
  const { rows } = await tx.query(
    `select ${REVISION_COLUMNS} from package_revisions r
      where r.org_id = $1 and r.package_id = $2 and r.status = 'draft' for update`,
    [actor.orgId, pkg.id],
  );
  const row = rows[0];
  if (!row) throw conflict("This scope has been reviewed and is locked. Start a new revision to change it.");
  if (!Number.isInteger(expectedVersion) || row.lock_version !== expectedVersion) throw stale("This package");
  return toRevision(row);
}

async function bumpVersion(tx: pg.PoolClient, actor: Actor, revisionId: string): Promise<void> {
  await tx.query(
    `update package_revisions set lock_version = lock_version + 1, updated_at = now() where org_id = $1 and id = $2`,
    [actor.orgId, revisionId],
  );
}

const blankToNull = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v === undefined || v === null || v === "" ? null : v));

const savePackageSchema = z.object({
  name: z.string().trim().min(1, "Enter a package name").max(200, "Keep the name under 200 characters"),
  currency: blankToNull.refine(
    (v) => v === null || (CURRENCIES as readonly string[]).includes(v),
    "Choose a currency from the list",
  ),
  needBy: blankToNull.refine((v) => v === null || isCalendarDate(v), "Enter a valid date"),
  deliveryBasis: blankToNull.refine((v) => v === null || v in DELIVERY_BASES, "Choose a delivery basis from the list"),
  deliveryLocation: blankToNull.refine((v) => v === null || v.length <= 500, "Keep the location under 500 characters"),
  deliveryNotes: blankToNull.refine((v) => v === null || v.length <= 2000, "Keep the notes under 2000 characters"),
});

/** savePackage: package name plus the draft's currency, need-by and delivery details. Drafts may be incomplete. */
export async function savePackage(actor: Actor, packageId: string, expectedVersion: number, input: unknown): Promise<void> {
  const parsed = savePackageSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the package details", fieldErrorsFrom(parsed.error));
  const d = parsed.data;
  await withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const draft = await lockDraft(tx, actor, pkg, expectedVersion);
    await tx.query(`update packages set name = $3 where org_id = $1 and id = $2`, [actor.orgId, pkg.id, d.name]);
    await tx.query(
      `update package_revisions
          set currency = $3, need_by = $4, delivery_basis = $5, delivery_location = $6, delivery_notes = $7,
              lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, draft.id, d.currency, d.needBy, d.deliveryBasis, d.deliveryLocation, d.deliveryNotes],
    );
    await recordAudit(tx, actor, {
      eventType: "package.details_saved",
      entityType: "package_revision",
      entityId: draft.id,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { revisionNo: draft.revisionNo },
    });
  });
}

export interface UploadResult {
  importId: string;
  /** True when this exact file was uploaded to this package before; the prior import is reopened. */
  replay: boolean;
}

/**
 * uploadTakeoff: validates and parses the CSV, stores the original privately and
 * records every source row. No takeoff lines exist until a mapping is confirmed.
 */
export async function uploadTakeoff(
  store: ObjectStore,
  actor: Actor,
  packageId: string,
  file: { filename: string; bytes: Buffer },
): Promise<UploadResult> {
  const pool = getPool();
  const pkg = await requirePackage(pool, actor, packageId);
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const prior = await findImportByHash(pool, actor, pkg.id, sha256);
  if (prior) return { importId: prior, replay: true };

  const { rows: drafts } = await pool.query(
    `select 1 from package_revisions where org_id = $1 and package_id = $2 and status = 'draft'`,
    [actor.orgId, pkg.id],
  );
  if (drafts.length === 0) {
    throw conflict("This scope has been reviewed and is locked. Start a new revision to add a takeoff.");
  }
  // Enforce byte, row, column and cell limits before anything is stored.
  if (file.bytes.length > 0 && file.bytes.length <= ARTIFACT_LIMITS.takeoff_csv.maxBytes && !file.bytes.includes(0)) {
    parseCsv(file.bytes);
  }

  return withTx((tx) => insertImport(tx, store, actor, pkg, file, sha256));
}

/**
 * Stores the original privately and records every source row. Call inside a
 * transaction after authorizing the package and checking its draft is open.
 */
export async function insertImport(
  tx: pg.PoolClient,
  store: ObjectStore,
  actor: Actor,
  pkg: PackageRef,
  file: { filename: string; bytes: Buffer },
  sha256: string,
): Promise<UploadResult> {
  // Identical concurrent uploads queue here; the later one then finds the earlier import
  // and reopens it without storing a second copy of the file.
  await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`takeoff-import:${pkg.id}:${sha256}`]);
  const prior = await findImportByHash(tx, actor, pkg.id, sha256);
  if (prior) return { importId: prior, replay: true };
  // The savepoint covers the stored artifact too, so a lost race leaves no orphaned artifact row.
  await tx.query("savepoint import_insert");
  const artifact = await storeArtifact(tx, store, actor, {
    projectId: pkg.project.id,
    kind: "takeoff_csv",
    filename: file.filename,
    bytes: file.bytes,
  });
  const parsed = parseCsv(file.bytes);
  let importId: string;
  try {
    const { rows } = await tx.query(
      `insert into csv_imports
         (org_id, package_id, artifact_id, content_sha256, parser_version, delimiter, header, row_count, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [
        actor.orgId,
        pkg.id,
        artifact.id,
        sha256,
        CSV_PARSER_VERSION,
        parsed.delimiter,
        JSON.stringify(parsed.header),
        parsed.rows.length,
        actor.userId,
      ],
    );
    importId = rows[0].id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Lost a race with an identical upload: reopen that one.
    await tx.query("rollback to savepoint import_insert");
    const existing = await findImportByHash(tx, actor, pkg.id, sha256);
    if (!existing) throw error;
    return { importId: existing, replay: true };
  }
  await tx.query(
    `insert into csv_raw_rows (org_id, import_id, row_number, cells)
     select $1, $2, r.row_number, r.cells
       from jsonb_to_recordset($3::jsonb) as r(row_number integer, cells jsonb)`,
    [actor.orgId, importId, JSON.stringify(parsed.rows.map((r) => ({ row_number: r.rowNumber, cells: r.cells })))],
  );
  await recordAudit(tx, actor, {
    eventType: "takeoff.uploaded",
    entityType: "csv_import",
    entityId: importId,
    projectId: pkg.project.id,
    packageId: pkg.id,
    metadata: { artifactId: artifact.id, sha256, rowCount: parsed.rows.length, parserVersion: CSV_PARSER_VERSION },
  });
  return { importId, replay: false };
}

async function findImportByHash(db: Db, actor: Actor, packageId: string, sha256: string): Promise<string | null> {
  const { rows } = await db.query(
    `select id from csv_imports where org_id = $1 and package_id = $2 and content_sha256 = $3`,
    [actor.orgId, packageId, sha256],
  );
  return rows[0]?.id ?? null;
}

export interface ImportDetail {
  id: string;
  pkg: PackageRef;
  artifactId: string;
  filename: string;
  header: string[];
  rowCount: number;
  createdAt: Date;
  createdByName: string;
  /** Set once the buyer confirmed a mapping; the import's lines are then in the package. */
  appliedMapping: ColumnMapping | null;
  /** Version of the open draft, or null when the scope is reviewed and locked. */
  draftLockVersion: number | null;
}

async function requireImport(db: Db, actor: Actor, importId: string) {
  if (!isUuid(importId)) throw notFound("Import");
  const { rows } = await db.query(
    `select i.id, i.package_id, i.artifact_id, i.header, i.row_count, i.column_mapping, i.created_at,
            a.original_filename, u.display_name
       from csv_imports i
       join artifacts a on a.org_id = i.org_id and a.id = i.artifact_id
       join users u on u.id = i.created_by
      where i.org_id = $1 and i.id = $2`,
    [actor.orgId, importId],
  );
  const row = rows[0];
  if (!row) throw notFound("Import");
  let pkg: PackageRef;
  try {
    pkg = await requirePackage(db, actor, row.package_id);
  } catch {
    throw notFound("Import");
  }
  return { row, pkg };
}

export async function getImport(actor: Actor, importId: string): Promise<ImportDetail> {
  const db = getPool();
  const { row, pkg } = await requireImport(db, actor, importId);
  const { rows: draft } = await db.query(
    `select lock_version from package_revisions where org_id = $1 and package_id = $2 and status = 'draft'`,
    [actor.orgId, pkg.id],
  );
  return {
    id: row.id,
    pkg,
    artifactId: row.artifact_id,
    filename: row.original_filename,
    header: row.header,
    rowCount: row.row_count,
    createdAt: row.created_at,
    createdByName: row.display_name,
    appliedMapping: row.column_mapping,
    draftLockVersion: draft[0]?.lock_version ?? null,
  };
}

export interface MappingPreviewRow {
  rowNumber: number;
  cells: string[];
  blank: boolean;
  issues: string[];
}

export interface MappingPreview {
  rows: MappingPreviewRow[];
  totals: { rows: number; ready: number; needsAttention: number; blank: number };
}

/**
 * previewMapping: shows how every source row would land under a mapping.
 * Writes nothing. With an incomplete mapping it returns the raw rows only.
 */
export async function previewMapping(actor: Actor, importId: string, mapping: ColumnMapping): Promise<MappingPreview> {
  const db = getPool();
  const { row } = await requireImport(db, actor, importId);
  const usable = validateMapping(mapping, (row.header as string[]).length) === null;
  const raw = await loadRawRows(db, actor, row.id);
  const shape = rowShapeOf(row.header as string[], raw);
  const rows = raw.map((r) => {
    const blank = isBlankRow(r.cells);
    if (blank || !usable) return { rowNumber: r.rowNumber, cells: r.cells, blank, issues: [] };
    const n = normalizeRow(r.cells, mapping, shape);
    return {
      rowNumber: r.rowNumber,
      cells: r.cells,
      blank,
      issues: normalizedLineIssues(n),
    };
  });
  const blank = rows.filter((r) => r.blank).length;
  const needsAttention = rows.filter((r) => r.issues.length > 0).length;
  return { rows, totals: { rows: rows.length, blank, needsAttention, ready: rows.length - blank - needsAttention } };
}

async function loadRawRows(db: Db, actor: Actor, importId: string) {
  const { rows } = await db.query(
    `select id, row_number, cells from csv_raw_rows where org_id = $1 and import_id = $2 order by row_number`,
    [actor.orgId, importId],
  );
  return rows.map((r) => ({ id: r.id as string, rowNumber: r.row_number as number, cells: r.cells as string[] }));
}

/**
 * Confirms the mapping and adds one takeoff line per non-blank source row to
 * the draft. Rows with problems are added out of scope with their raw values,
 * so nothing is dropped; blank rows stay in the stored source rows only.
 */
export async function applyMapping(
  actor: Actor,
  importId: string,
  expectedVersion: number,
  mapping: ColumnMapping,
): Promise<{ packageId: string; added: number; needsAttention: number; blank: number }> {
  return withTx(async (tx) => {
    const { row, pkg } = await requireImport(tx, actor, importId);
    const errors = validateMapping(mapping, (row.header as string[]).length);
    if (errors) throw invalid("Check the column mapping", errors);
    const draft = await lockDraft(tx, actor, pkg, expectedVersion);
    return addImportLines(tx, actor, pkg, draft, row.id, mapping);
  });
}

/**
 * Adds one takeoff line per non-blank source row of an import to the locked
 * draft. Call inside a transaction holding the draft lock.
 */
export async function addImportLines(
  tx: pg.PoolClient,
  actor: Actor,
  pkg: PackageRef,
  draft: { id: string; revisionNo: number },
  importId: string,
  mapping: ColumnMapping,
): Promise<{ packageId: string; added: number; needsAttention: number; blank: number }> {
  // Re-read under the draft lock: a second confirmation must not add the rows twice.
  const { rows: current } = await tx.query(
    `select column_mapping is not null as mapped, header from csv_imports where org_id = $1 and id = $2 for update`,
    [actor.orgId, importId],
  );
  if (current[0].mapped) throw conflict("This file was already imported into the package. Its rows were not added again.");

  const raw = await loadRawRows(tx, actor, importId);
  const { rows: maxRows } = await tx.query(
    `select coalesce(max(position), 0)::int as max from takeoff_lines where org_id = $1 and package_revision_id = $2`,
    [actor.orgId, draft.id],
  );
  let position: number = maxRows[0].max;
  let needsAttention = 0;
  const payload = [];
  const shape = rowShapeOf(current[0].header as string[], raw);
  for (const r of raw) {
    if (isBlankRow(r.cells)) continue;
    const n = normalizeRow(r.cells, mapping, shape);
    const complete = normalizedLineIssues(n).length === 0;
    if (!complete) needsAttention++;
    payload.push({
      position: ++position,
      raw_row_id: r.id,
      source_row_number: r.rowNumber,
      raw_item_ref: n.raw.itemRef,
      raw_description: n.raw.description,
      raw_spec: n.raw.spec,
      raw_quantity: n.raw.quantity,
      raw_unit: n.raw.unit,
      raw_notes: n.raw.notes,
      item_ref: n.itemRef,
      description: n.description,
      spec: n.spec,
      quantity: n.quantity,
      unit: n.unit,
      notes: n.notes,
      source_shape_issue: n.shapeIssue,
      selected: complete,
    });
  }
  await tx.query(
    `insert into takeoff_lines
       (org_id, package_revision_id, position, import_id, raw_row_id, source_row_number,
        raw_item_ref, raw_description, raw_spec, raw_quantity, raw_unit, raw_notes,
        item_ref, description, spec, quantity, unit, notes, source_shape_issue, selected, updated_by)
     select $1, $2, r.position, $3, r.raw_row_id, r.source_row_number,
            r.raw_item_ref, r.raw_description, r.raw_spec, r.raw_quantity, r.raw_unit, r.raw_notes,
            r.item_ref, r.description, r.spec, r.quantity::numeric, r.unit, r.notes, r.source_shape_issue, r.selected, $4
       from jsonb_to_recordset($5::jsonb) as r(
         position integer, raw_row_id uuid, source_row_number integer,
         raw_item_ref text, raw_description text, raw_spec text, raw_quantity text, raw_unit text, raw_notes text,
         item_ref text, description text, spec text, quantity text, unit text, notes text, source_shape_issue text,
         selected boolean)`,
    [actor.orgId, draft.id, importId, actor.userId, JSON.stringify(payload)],
  );
  await tx.query(
    `update csv_imports set column_mapping = $3, mapping_version = $4, mapped_by = $5, mapped_at = now()
      where org_id = $1 and id = $2`,
    [actor.orgId, importId, JSON.stringify(mapping), MAPPING_VERSION, actor.userId],
  );
  await bumpVersion(tx, actor, draft.id);
  const blank = raw.length - payload.length;
  await recordAudit(tx, actor, {
    eventType: "takeoff.mapping_applied",
    entityType: "csv_import",
    entityId: importId,
    projectId: pkg.project.id,
    packageId: pkg.id,
    metadata: {
      revisionNo: draft.revisionNo,
      mapping,
      mappingVersion: MAPPING_VERSION,
      linesAdded: payload.length,
      needsAttention,
      blankRows: blank,
    },
  });
  return { packageId: pkg.id, added: payload.length, needsAttention, blank };
}

const EDITABLE = ["itemRef", "description", "spec", "quantity", "unit", "notes"] as const;
type Editable = (typeof EDITABLE)[number];
const COLUMN: Record<Editable, string> = {
  itemRef: "item_ref",
  description: "description",
  spec: "spec",
  quantity: "quantity",
  unit: "unit",
  notes: "notes",
};

async function loadLineForUpdate(tx: pg.PoolClient, actor: Actor, revisionId: string, lineId: string) {
  if (!isUuid(lineId)) throw notFound("Line");
  const { rows } = await tx.query(
    `select id, position, item_ref, description, spec, quantity::text as quantity, unit, notes, selected,
            raw_item_ref, raw_spec, source_shape_issue
       from takeoff_lines where org_id = $1 and package_revision_id = $2 and id = $3 for update`,
    [actor.orgId, revisionId, lineId],
  );
  if (!rows[0]) throw notFound("Line");
  return rows[0];
}

/** Buyer correction of one draft line. Each changed field keeps its previous value in the edit history. */
export async function updateLine(
  actor: Actor,
  packageId: string,
  expectedVersion: number,
  lineId: string,
  input: Partial<Record<Editable, unknown>>,
): Promise<void> {
  const errors: Record<string, string> = {};
  const next: Record<Editable, string | null> = {
    itemRef: null,
    description: null,
    spec: null,
    quantity: null,
    unit: null,
    notes: null,
  };
  for (const field of EDITABLE) {
    const text = typeof input[field] === "string" ? (input[field] as string).trim() : "";
    if (field === "quantity") {
      if (text === "") continue;
      const parsed = parseQuantity(text);
      if ("error" in parsed) errors.quantity = parsed.error;
      else next.quantity = parsed.value;
    } else if (text.length > FIELD_MAX[field]) {
      errors[field] = `Keep this under ${FIELD_MAX[field]} characters`;
    } else {
      next[field] = text === "" ? null : text;
    }
  }
  if (Object.keys(errors).length > 0) throw invalid("Check the line", errors);

  await withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const draft = await lockDraft(tx, actor, pkg, expectedVersion);
    const line = await loadLineForUpdate(tx, actor, draft.id, lineId);
    // Single-line inputs drop line breaks. A multi-line source value that comes back
    // unchanged apart from that was not edited, so keep it as imported.
    for (const field of EDITABLE) {
      const before = line[COLUMN[field]] as string | null;
      if (field !== "quantity" && before !== null && /[\r\n]/.test(before) && before.replace(/[\r\n]/g, "").trim() === next[field]) {
        next[field] = before;
      }
    }
    if (line.selected) {
      const missing: Record<string, string> = {};
      if (!next.description) missing.description = "A line in scope needs a description";
      if (!next.quantity) missing.quantity = "A line in scope needs a quantity";
      if (!next.unit) missing.unit = "A line in scope needs a unit";
      if (Object.keys(missing).length > 0) throw invalid("Fill in the line, or take it out of scope first", missing);
    }
    const changed: string[] = [];
    for (const field of EDITABLE) {
      const before = line[COLUMN[field]] as string | null;
      const after = next[field];
      const same = field === "quantity" ? sameDecimal(before, after) : before === after;
      if (same) continue;
      changed.push(field);
      await tx.query(
        `insert into takeoff_line_edits (org_id, takeoff_line_id, field, old_value, new_value, edited_by)
         values ($1, $2, $3, $4, $5, $6)`,
        [actor.orgId, line.id, COLUMN[field], before, after, actor.userId],
      );
    }
    // Saving a line whose source row was wider than its headings is the buyer's check of its values.
    if (line.source_shape_issue) {
      changed.push("sourceShapeIssue");
      await tx.query(
        `insert into takeoff_line_edits (org_id, takeoff_line_id, field, old_value, new_value, edited_by)
         values ($1, $2, 'source_shape_issue', $3, null, $4)`,
        [actor.orgId, line.id, line.source_shape_issue, actor.userId],
      );
    }
    if (changed.length === 0) return;
    await tx.query(
      `update takeoff_lines
          set item_ref = $3, description = $4, spec = $5, quantity = $6::numeric, unit = $7, notes = $8,
              source_shape_issue = null, updated_by = $9, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, line.id, next.itemRef, next.description, next.spec, next.quantity, next.unit, next.notes, actor.userId],
    );
    await bumpVersion(tx, actor, draft.id);
    await recordAudit(tx, actor, {
      eventType: "takeoff.line_edited",
      entityType: "takeoff_line",
      entityId: line.id,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { revisionNo: draft.revisionNo, position: line.position, fields: changed },
    });
  });
}

function sameDecimal(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  return normalizeDecimal(a) === normalizeDecimal(b);
}
const normalizeDecimal = (v: string) => trimDecimal(v.replace(/^0+(?=\d)/, ""));

/** Puts a line in or out of scope. Only complete lines can be put in. */
export async function setLineSelected(
  actor: Actor,
  packageId: string,
  expectedVersion: number,
  lineId: string,
  selected: boolean,
): Promise<void> {
  await withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const draft = await lockDraft(tx, actor, pkg, expectedVersion);
    const line = await loadLineForUpdate(tx, actor, draft.id, lineId);
    if (line.selected === selected) return;
    if (
      selected &&
      lineIssues({
        ...line,
        itemRef: line.item_ref,
        rawItemRef: line.raw_item_ref,
        rawSpec: line.raw_spec,
        shapeIssue: line.source_shape_issue,
      }).length > 0
    ) {
      throw invalid(`Line ${line.position} still has a problem. Fix it before adding it to scope.`);
    }
    await tx.query(
      `insert into takeoff_line_edits (org_id, takeoff_line_id, field, old_value, new_value, edited_by)
       values ($1, $2, 'selected', $3, $4, $5)`,
      [actor.orgId, line.id, String(line.selected), String(selected), actor.userId],
    );
    await tx.query(
      `update takeoff_lines set selected = $3, updated_by = $4, updated_at = now() where org_id = $1 and id = $2`,
      [actor.orgId, line.id, selected, actor.userId],
    );
    await bumpVersion(tx, actor, draft.id);
    await recordAudit(tx, actor, {
      eventType: selected ? "takeoff.line_selected" : "takeoff.line_deselected",
      entityType: "takeoff_line",
      entityId: line.id,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { revisionNo: draft.revisionNo, position: line.position },
    });
  });
}

/**
 * reviewScope: freezes the draft as the reviewed scope. Requires a currency,
 * at least one line in scope and the buyer's confirmation that the scope is
 * ready to source. The database then rejects any change to it.
 */
export async function reviewScope(
  actor: Actor,
  packageId: string,
  expectedVersion: number,
  input: { okToSource: boolean },
): Promise<{ revisionNo: number }> {
  return withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const draft = await lockDraft(tx, actor, pkg, expectedVersion);
    return freezeDraft(tx, actor, pkg, draft, input.okToSource);
  });
}

/**
 * Freezes a locked draft as reviewed scope after checking it is complete.
 * Call inside a transaction holding the draft lock.
 */
export async function freezeDraft(
  tx: pg.PoolClient,
  actor: Actor,
  pkg: PackageRef,
  draft: { id: string; revisionNo: number; currency: string | null },
  okToSource: boolean,
  auditMetadata: Record<string, unknown> = {},
): Promise<{ revisionNo: number }> {
  const errors: Record<string, string> = {};
  if (!draft.currency) errors.currency = "Choose the package currency before reviewing";
  const { rows } = await tx.query(
    `select count(*)::int as n from takeoff_lines where org_id = $1 and package_revision_id = $2 and selected`,
    [actor.orgId, draft.id],
  );
  if (rows[0].n === 0) errors.lines = "Put at least one line in scope";
  if (!okToSource) errors.okToSource = "Confirm the scope is ready to send to suppliers";
  if (Object.keys(errors).length > 0) throw invalid("The scope is not ready to review", errors);
  await tx.query(
    `update package_revisions
        set status = 'reviewed', ok_to_source = true, reviewed_by = $3, reviewed_at = now(),
            lock_version = lock_version + 1, updated_at = now()
      where org_id = $1 and id = $2`,
    [actor.orgId, draft.id, actor.userId],
  );
  await recordAudit(tx, actor, {
    eventType: "package.scope_reviewed",
    entityType: "package_revision",
    entityId: draft.id,
    projectId: pkg.project.id,
    packageId: pkg.id,
    metadata: { revisionNo: draft.revisionNo, selectedLines: rows[0].n, ...auditMetadata },
  });
  return { revisionNo: draft.revisionNo };
}

/**
 * Starts a new draft from the latest reviewed scope. The reviewed revision and
 * its lines are copied, never changed, so RFQs that pin it stay intact.
 */
export async function startRevision(actor: Actor, packageId: string): Promise<{ revisionNo: number }> {
  return withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const { rows } = await tx.query(
      `select ${REVISION_COLUMNS} from package_revisions r
        where r.org_id = $1 and r.package_id = $2 order by r.revision_no desc limit 1 for update`,
      [actor.orgId, pkg.id],
    );
    const latest = rows[0];
    if (!latest || latest.status !== "reviewed") throw conflict("This package already has a draft revision open.");
    const revisionNo: number = latest.revision_no + 1;
    let draftId: string;
    try {
      const inserted = await tx.query(
        `insert into package_revisions
           (org_id, package_id, revision_no, currency, need_by, delivery_basis, delivery_location, delivery_notes,
            created_by, lock_version)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
        [
          actor.orgId,
          pkg.id,
          revisionNo,
          latest.currency,
          latest.need_by,
          latest.delivery_basis,
          latest.delivery_location,
          latest.delivery_notes,
          actor.userId,
          // Versions keep counting up across revisions, so a page from an earlier draft can never match this one.
          latest.lock_version + 1,
        ],
      );
      draftId = inserted.rows[0].id;
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict("This package already has a draft revision open.");
      throw error;
    }
    await tx.query(
      `insert into takeoff_lines
         (org_id, package_revision_id, position, import_id, raw_row_id, source_row_number, origin_line_id,
          raw_item_ref, raw_description, raw_spec, raw_quantity, raw_unit, raw_notes,
          item_ref, description, spec, quantity, unit, notes, source_shape_issue, selected, updated_by)
       select org_id, $3, position, import_id, raw_row_id, source_row_number, id,
              raw_item_ref, raw_description, raw_spec, raw_quantity, raw_unit, raw_notes,
              item_ref, description, spec, quantity, unit, notes, source_shape_issue, selected, $4
         from takeoff_lines where org_id = $1 and package_revision_id = $2`,
      [actor.orgId, latest.id, draftId, actor.userId],
    );
    await recordAudit(tx, actor, {
      eventType: "package.revision_started",
      entityType: "package_revision",
      entityId: draftId,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { revisionNo, fromRevisionNo: latest.revision_no },
    });
    return { revisionNo };
  });
}
