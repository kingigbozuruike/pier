/**
 * Headless sourcing runs: a takeoff plus job context goes in; a frozen,
 * reproducible plan (lots, routed suppliers, scoped exceptions and the
 * proposed request batch) comes out, waiting for one batch approval.
 * Nothing here contacts a supplier.
 */
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { requireProject, type PackageRef, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { ARTIFACT_LIMITS } from "../artifacts/service";
import { recordAudit } from "../audit";
import { isCalendarDate } from "../dates";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { CURRENCIES, DELIVERY_BASES, type DeliveryBasis } from "../packages/options";
import { addImportLines, freezeDraft, insertImport, insertPackage, trimDecimal } from "../packages/service";
import type { ObjectStore } from "../storage/object-store";
import { parseCsv } from "../takeoff/csv";
import { FIELD_LABELS, REQUIRED_FIELDS, isBlankRow, lineIssues, lookAlikeKey, normalizeRow, normalizedLineIssues, rowShapeOf, suggestMapping, validateMapping } from "../takeoff/lines";
import { fieldErrorsFrom } from "../validation";
import { enqueueJob, type JobContext, type JobDefinition } from "../workflow/jobs";
import { canonicalHash } from "./canonical";
import { directoryLockKey } from "./directory";
import { MIN_COMPARABLE_OFFERS_PER_LOT } from "./evidence";
import { lockSourcingJob } from "./job-lock";
import type { RunRecommendation } from "./progression";
import {
  DEFAULT_ROUTING_POLICY,
  PLANNER_VERSION,
  planSourcing,
  routingOf,
  type PlanningInput,
  type PlanningOutput,
  type PlanningSupplier,
} from "./planner";

export type RunStatus =
  | "planning"
  | "needs_batch_approval"
  | "dispatching"
  | "awaiting_quotes"
  | "recommendation_ready"
  | "blocked"
  | "superseded";

/** Statuses a run can still be replaced from: nothing has gone to a supplier. */
const REPLACEABLE: RunStatus[] = ["planning", "needs_batch_approval", "blocked"];

export const DOCUMENTED_TAKEOFF_HEADERS = ["Item", "Description", "Spec", "Qty", "UOM", "Notes"];

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep this under ${max} characters`)
    .nullish()
    .transform((v) => (v ? v : null));
const optionalDate = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v ? v : null))
  .refine((v) => v === null || isCalendarDate(v), "Enter a date as YYYY-MM-DD");

const jobContextSchema = z
  .object({
    jobReference: z.string().trim().min(1, "Enter the job reference").max(100, "Keep the job reference under 100 characters"),
    projectName: optionalText(200),
    packageName: optionalText(200),
    currency: z.enum(CURRENCIES, "Choose a supported currency"),
    needBy: z.string().trim().refine(isCalendarDate, "Enter the need-by date as YYYY-MM-DD"),
    deliveryBasis: z.enum(Object.keys(DELIVERY_BASES) as [DeliveryBasis, ...DeliveryBasis[]], "Choose a delivery basis"),
    deliveryLocation: optionalText(500),
    deliveryNotes: optionalText(2000),
    deliveryPostalCode: z
      .string()
      .nullish()
      .transform((v) => (v ? v.replace(/[\s-]+/g, "").toUpperCase() : null))
      .refine((v) => v === null || /^[0-9A-Z]{3,10}$/.test(v), "Enter a postal code of 3 to 10 letters or digits"),
    responseDue: optionalDate,
    excludeSourceRows: z.array(z.number().int().min(2).max(5001)).max(5000).default([]),
    minComparableOffersPerLot: z.number().int().min(1).max(2_147_483_647).default(MIN_COMPARABLE_OFFERS_PER_LOT),
  })
  .superRefine((v, ctx) => {
    if (v.deliveryBasis !== "supplier_pickup") {
      if (!v.deliveryLocation) ctx.addIssue({ code: "custom", path: ["deliveryLocation"], message: "Enter where the materials are delivered" });
    }
    // Suppliers are routed by service area, so anything delivered needs the postal code.
    if (v.deliveryBasis !== "supplier_pickup" && !v.deliveryPostalCode) {
      ctx.addIssue({ code: "custom", path: ["deliveryPostalCode"], message: "Enter the delivery postal code so suppliers can be matched to the site" });
    }
    if (v.deliveryBasis === "other" && !v.deliveryNotes) {
      ctx.addIssue({ code: "custom", path: ["deliveryNotes"], message: "Describe the delivery basis in the notes" });
    }
  });

export type JobContextInput = z.input<typeof jobContextSchema>;

export interface StartRunResult {
  runId: string;
  projectId: string;
  packageId: string;
  revisionNo: number;
  /** True when this exact file and job details were already accepted for this job and package; the existing run is returned. */
  replay: boolean;
  /** The run this one replaced, when the package was re-submitted with a different takeoff or job details. */
  supersededRunId: string | null;
  rows: { total: number; blank: number; lines: number; needsAttention: number };
}

/**
 * startSourcingFromTakeoff: the headless entry point. Validates the job
 * context and the documented CSV shape, finds or creates the job (project)
 * and package, imports and freezes the scope, and queues planning, all in
 * one transaction. Re-submitting identical bytes with the same job details
 * returns the existing run; the same bytes with changed details (dates,
 * delivery, currency) re-plan the same scope as a new revision.
 */
export async function startSourcingFromTakeoff(
  store: ObjectStore,
  actor: Actor,
  input: unknown,
  file: { filename: string; bytes: Buffer },
  options: { today?: string } = {},
): Promise<StartRunResult> {
  const parsed = jobContextSchema.safeParse(input);
  if (!parsed.success) throw invalid("Check the job details", fieldErrorsFrom(parsed.error));
  const job = parsed.data;
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const dateErrors: Record<string, string> = {};
  if (job.needBy < today) dateErrors.needBy = "The need-by date is in the past";
  if (job.responseDue !== null && job.responseDue < today) dateErrors.responseDue = "The response date is in the past";
  if (job.responseDue !== null && job.responseDue > job.needBy) dateErrors.responseDue = "Quotes must be due on or before the need-by date";
  if (Object.keys(dateErrors).length > 0) throw invalid("Check the job dates", dateErrors);
  const packageName = job.packageName ?? "Materials";

  if (file.bytes.length === 0) throw invalid("The takeoff file is empty", { file: "The file is empty" });
  if (file.bytes.length > ARTIFACT_LIMITS.takeoff_csv.maxBytes) {
    const mb = ARTIFACT_LIMITS.takeoff_csv.maxBytes / (1024 * 1024);
    throw invalid(`The takeoff file is larger than the ${mb} MB limit`, { file: `The file is larger than the ${mb} MB limit` });
  }
  if (file.bytes.includes(0)) throw invalid("Upload the takeoff as a UTF-8 CSV file", { file: "This file is not a UTF-8 CSV" });
  const csv = parseCsv(file.bytes);
  const mapping = suggestMapping(csv.header);
  const mappingErrors = validateMapping(mapping, csv.header.length);
  if (mappingErrors) {
    const missing = REQUIRED_FIELDS.filter((f) => mappingErrors[f]).map((f) => FIELD_LABELS[f].toLowerCase());
    throw invalid(
      `This file is not in the documented takeoff format (${DOCUMENTED_TAKEOFF_HEADERS.join(", ")}). No column was recognised for: ${missing.join(", ")}.`,
      { file: "Use the documented column headings" },
    );
  }
  const nonBlank = csv.rows.filter((r) => !isBlankRow(r.cells));
  const excluded = [...new Set(job.excludeSourceRows)].sort((a, b) => a - b);
  const excludedSet = new Set(excluded);
  const presentRows = new Set(nonBlank.map((row) => row.rowNumber));
  if (excluded.some((rowNumber) => !presentRows.has(rowNumber))) {
    throw invalid("Exclude only source rows present in this takeoff");
  }
  const shape = rowShapeOf(csv.header, csv.rows);
  const usable = nonBlank.filter((r) => !excludedSet.has(r.rowNumber) && normalizedLineIssues(normalizeRow(r.cells, mapping, shape)).length === 0).length;
  if (usable === 0) {
    throw invalid("No row in this takeoff has a description, quantity and unit, so there is nothing to source.", {
      file: "Every row needs a description, a numeric quantity and a unit",
    });
  }
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");

  return withTx(async (tx) => {
    // Serialize submissions for one job so concurrent identical uploads resolve to one run.
    await lockSourcingJob(tx, actor.orgId, job.jobReference);
    const project = await findOrCreateProject(tx, actor, job.jobReference, job.projectName);

    const { rows: replayRows } = await tx.query(
      `select r.id, r.status, r.package_id, r.package_revision_id, r.import_id, p.name as package_name, v.revision_no,
              v.currency, to_char(v.need_by, 'YYYY-MM-DD') as need_by, v.delivery_basis, v.delivery_location,
              v.delivery_notes, r.delivery_postal_code, to_char(r.response_due, 'YYYY-MM-DD') as response_due,
              r.output, r.status = 'blocked' and r.output is null as planning_failed,
              r.min_comparable_offers_per_lot
         from sourcing_runs r
         join packages p on p.org_id = r.org_id and p.id = r.package_id
         join package_revisions v on v.org_id = r.org_id and v.id = r.package_revision_id
        where r.org_id = $1 and r.project_id = $2 and r.takeoff_sha256 = $3
          and lower(btrim(p.name)) = lower($4) and r.status <> 'superseded'
        for update of r`,
      [actor.orgId, project.id, sha256, packageName],
    );
    const counts = rowCounts(csv.rows.length, nonBlank.length, usable + excluded.length);
    const same = replayRows[0];
    if (same) {
      const changed = changedJobContext(same, job);
      const { rows: recorded } = await tx.query<{ source_row_number: number }>(
        `select l.source_row_number from takeoff_lines l where l.org_id = $1 and l.package_revision_id = $2
          and exists (select 1 from takeoff_line_edits e where e.org_id = l.org_id and e.takeoff_line_id = l.id
            and e.field = 'selected' and e.new_value = 'false') order by l.source_row_number`,
        [actor.orgId, same.package_revision_id],
      );
      if (canonicalHash(recorded.map((row) => row.source_row_number)) !== canonicalHash(excluded)) changed.push("excluded source rows");
      // A run whose planning failed has no plan to replay; resubmitting is how the buyer retries it.
      const retry = changed.length === 0 && same.planning_failed === true;
      // The directory has changed who this takeoff would go to (a supplier fix): plan again rather than replay.
      const stale =
        changed.length === 0 &&
        !retry &&
        same.output !== null &&
        canonicalHash(routingOf(planSourcing(await loadPlanningInput(tx, actor.orgId, same.id)))) !==
          canonicalHash(routingOf(same.output as PlanningOutput)) &&
        (await isReplaceable(tx, actor.orgId, same.package_id, same.status));
      if (changed.length === 0 && !retry && !stale) {
        return {
          runId: same.id,
          projectId: project.id,
          packageId: same.package_id,
          revisionNo: same.revision_no,
          replay: true,
          supersededRunId: null,
          rows: counts,
        };
      }
      // Same takeoff, different job details or planning facts: re-plan the same scope.
      const replacing = { id: same.id as string, status: same.status as RunStatus };
      const pkg: PackageRef = { id: same.package_id, name: same.package_name, project };
      if (!(await isReplaceable(tx, actor.orgId, pkg.id, replacing.status))) {
        throw conflict(
          `Requests for package "${pkg.name}" have already gone to suppliers, so its job details (${changed.join(", ")}) can no longer be changed.`,
        );
      }
      const draft = await copyScopeToNewRevision(tx, actor, pkg, same.package_revision_id, replacing.id, changed);
      if (recorded.length > 0) {
        await tx.query(`update takeoff_lines l set selected = true
          from takeoff_lines prev where l.org_id = $1 and l.package_revision_id = $2
            and prev.org_id = l.org_id and prev.package_revision_id = $3 and prev.position = l.position
            and exists (select 1 from takeoff_line_edits e where e.org_id = prev.org_id and e.takeoff_line_id = prev.id
              and e.field = 'selected' and e.old_value = 'true' and e.new_value = 'false')`,
        [actor.orgId, draft.id, same.package_revision_id]);
      }
      await recordScopeExclusions(tx, actor, draft.id, excluded);
      return createRun(tx, actor, job, {
        pkg,
        draft,
        importId: same.import_id,
        sha256,
        replacing,
        reason: retry
          ? "Planning failed; re-planned the same takeoff when it was submitted again"
          : stale
            ? "Supplier directory changes alter this plan's routing; re-planned the same takeoff when it was submitted again"
            : `Job details changed (${changed.join(", ")}); re-planned the same takeoff`,
        auditMetadata: retry
          ? { retryAfterPlanningFailure: true }
          : stale
            ? { routingChanged: true }
            : { jobDetailsChanged: changed },
        rows: counts,
      });
    }

    const { pkg, draft, replacing } = await openDraftForTakeoff(tx, actor, project, packageName, sha256);
    const upload = await insertImport(tx, store, actor, pkg, file, sha256);
    const added = await addImportLines(tx, actor, pkg, draft, upload.importId, mapping);
    await recordScopeExclusions(tx, actor, draft.id, excluded);
    return createRun(tx, actor, job, {
      pkg,
      draft,
      importId: upload.importId,
      sha256,
      replacing,
      reason: "Replaced by a newer takeoff for the same package",
      auditMetadata: { linesAdded: added.added, needsAttention: added.needsAttention },
      rows: counts,
    });
  });
}

async function recordScopeExclusions(tx: pg.PoolClient, actor: Actor, revisionId: string, sourceRows: number[]) {
  if (sourceRows.length === 0) return;
  await tx.query(
    `insert into takeoff_line_edits (org_id, takeoff_line_id, field, old_value, new_value, edited_by)
     select org_id, id, 'selected', selected::text, 'false', $4
       from takeoff_lines where org_id = $1 and package_revision_id = $2 and source_row_number = any($3::int[])`,
    [actor.orgId, revisionId, sourceRows, actor.userId],
  );
  await tx.query(
    `update takeoff_lines set selected = false, updated_by = $4
      where org_id = $1 and package_revision_id = $2 and source_row_number = any($3::int[])`,
    [actor.orgId, revisionId, sourceRows, actor.userId],
  );
}

type JobDetails = z.output<typeof jobContextSchema>;

const JOB_CONTEXT_FIELDS = [
  ["currency", "currency", "currency"],
  ["needBy", "need_by", "need-by date"],
  ["deliveryBasis", "delivery_basis", "delivery basis"],
  ["deliveryLocation", "delivery_location", "delivery location"],
  ["deliveryNotes", "delivery_notes", "delivery notes"],
  ["deliveryPostalCode", "delivery_postal_code", "delivery postal code"],
  ["responseDue", "response_due", "response date"],
  ["minComparableOffersPerLot", "min_comparable_offers_per_lot", "minimum comparable offers per lot"],
] as const satisfies readonly (readonly [keyof JobDetails, string, string])[];

/** The job details a run was planned under that differ from this submission, as readable labels. */
function changedJobContext(run: Record<string, unknown>, job: JobDetails): string[] {
  return JOB_CONTEXT_FIELDS.filter(([key, column]) => (run[column] ?? null) !== (job[key] ?? null)).map(([, , label]) => label);
}

/**
 * Pins the job details on the draft, freezes it and creates its planning run,
 * superseding the run it replaces. Shared by new takeoffs and re-plans.
 */
async function createRun(
  tx: pg.PoolClient,
  actor: Actor,
  job: JobDetails,
  args: {
    pkg: PackageRef;
    draft: { id: string; revisionNo: number };
    importId: string;
    sha256: string;
    replacing: { id: string; status: RunStatus } | null;
    reason: string;
    auditMetadata: Record<string, unknown>;
    rows: StartRunResult["rows"];
  },
): Promise<StartRunResult> {
  const { pkg, draft, replacing } = args;
  await tx.query(
    `update package_revisions
        set currency = $3, need_by = $4, delivery_basis = $5, delivery_location = $6, delivery_notes = $7,
            lock_version = lock_version + 1, updated_at = now()
      where org_id = $1 and id = $2`,
    [actor.orgId, draft.id, job.currency, job.needBy, job.deliveryBasis, job.deliveryLocation, job.deliveryNotes],
  );
  await freezeDraft(tx, actor, pkg, { ...draft, currency: job.currency }, true, { via: "headless_takeoff" });

  const runId = randomUUID();
  if (replacing) {
    await tx.query(
      `update sourcing_runs set status = 'superseded', superseded_by = $3, updated_at = now() where org_id = $1 and id = $2`,
      [actor.orgId, replacing.id, runId],
    );
    await tx.query(
      `update sourcing_batch_approvals
          set status = 'invalidated', invalidated_reason = 'run_superseded', updated_at = now()
        where org_id = $1 and run_id = $2 and status = 'draft'`,
      [actor.orgId, replacing.id],
    );
    await recordRunEvent(tx, actor.orgId, replacing.id, replacing.status, "superseded", { userId: actor.userId }, args.reason);
  }
  await tx.query(
    `insert into sourcing_runs
       (id, org_id, project_id, package_id, package_revision_id, import_id, takeoff_sha256,
        delivery_postal_code, response_due, created_by, min_comparable_offers_per_lot)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [runId, actor.orgId, pkg.project.id, pkg.id, draft.id, args.importId, args.sha256, job.deliveryPostalCode, job.responseDue,
      actor.userId, job.minComparableOffersPerLot],
  );
  await recordRunEvent(tx, actor.orgId, runId, null, "planning", { userId: actor.userId }, "Takeoff accepted; planning queued");
  const queued = await enqueueJob(tx, { orgId: actor.orgId, runId, kind: "plan_sourcing_run", idempotencyKey: `plan:${runId}` });
  await recordAudit(tx, actor, {
    eventType: "sourcing_run.created",
    entityType: "sourcing_run",
    entityId: runId,
    projectId: pkg.project.id,
    packageId: pkg.id,
    metadata: {
      revisionNo: draft.revisionNo,
      importId: args.importId,
      sha256: args.sha256,
      jobId: queued.id,
      supersededRunId: replacing?.id ?? null,
      ...args.auditMetadata,
    },
  });
  return {
    runId,
    projectId: pkg.project.id,
    packageId: pkg.id,
    revisionNo: draft.revisionNo,
    replay: false,
    supersededRunId: replacing?.id ?? null,
    rows: args.rows,
  };
}

/** A new draft revision holding a copy of the replaced run's scope lines, untouched. */
async function copyScopeToNewRevision(
  tx: pg.PoolClient,
  actor: Actor,
  pkg: PackageRef,
  fromRevisionId: string,
  replacesRunId: string,
  changed: string[],
): Promise<{ id: string; revisionNo: number }> {
  await tx.query(`select id from packages where org_id = $1 and id = $2 for update`, [actor.orgId, pkg.id]);
  const { rows: latest } = await tx.query(
    `select id, revision_no, status, lock_version from package_revisions
      where org_id = $1 and package_id = $2 order by revision_no desc limit 1`,
    [actor.orgId, pkg.id],
  );
  if (latest[0].status !== "reviewed") throw conflict(`Package "${pkg.name}" has a draft open. Finish or discard it first.`);
  if (latest[0].id !== fromRevisionId) {
    throw conflict(
      `Package "${pkg.name}" scope was revised (revision ${latest[0].revision_no}) after this takeoff was planned, so it can't be re-planned from the takeoff. Upload the takeoff as the revised scope to plan it again.`,
    );
  }
  const { rows: from } = await tx.query(`select revision_no from package_revisions where org_id = $1 and id = $2`, [
    actor.orgId,
    fromRevisionId,
  ]);
  const revisionNo: number = latest[0].revision_no + 1;
  const { rows: inserted } = await tx.query(
    `insert into package_revisions (org_id, package_id, revision_no, created_by, lock_version)
     values ($1, $2, $3, $4, $5) returning id`,
    [actor.orgId, pkg.id, revisionNo, actor.userId, latest[0].lock_version + 1],
  );
  const draftId: string = inserted[0].id;
  await tx.query(
    `insert into takeoff_lines
       (org_id, package_revision_id, position, import_id, raw_row_id, source_row_number, origin_line_id,
        raw_item_ref, raw_description, raw_spec, raw_quantity, raw_unit, raw_notes,
        item_ref, description, spec, quantity, unit, notes, source_shape_issue, selected, updated_by)
     select org_id, $3, position, import_id, raw_row_id, source_row_number, id,
            raw_item_ref, raw_description, raw_spec, raw_quantity, raw_unit, raw_notes,
            item_ref, description, spec, quantity, unit, notes, source_shape_issue, selected, $4
       from takeoff_lines where org_id = $1 and package_revision_id = $2`,
    [actor.orgId, fromRevisionId, draftId, actor.userId],
  );
  await recordAudit(tx, actor, {
    eventType: "package.revision_started",
    entityType: "package_revision",
    entityId: draftId,
    projectId: pkg.project.id,
    packageId: pkg.id,
    metadata: {
      revisionNo,
      fromRevisionNo: from[0].revision_no,
      via: "headless_takeoff",
      replacesRunId,
      jobDetailsChanged: changed,
    },
  });
  return { id: draftId, revisionNo };
}

const rowCounts = (total: number, nonBlank: number, usable: number) => ({
  total,
  blank: total - nonBlank,
  lines: nonBlank,
  needsAttention: nonBlank - usable,
});

/** The job is the project with this job reference that the actor can open; a new one is created otherwise. */
async function findOrCreateProject(tx: pg.PoolClient, actor: Actor, jobReference: string, projectName: string | null): Promise<ProjectRef> {
  const { rows } = await tx.query(
    `select p.id from projects p
      where p.org_id = $1 and lower(btrim(p.job_reference)) = lower($2)
        and ($3 = 'admin' or exists (
              select 1 from project_members m where m.org_id = p.org_id and m.project_id = p.id and m.user_id = $4))
      order by p.created_at, p.id`,
    [actor.orgId, jobReference, actor.role, actor.userId],
  );
  if (rows.length > 1) {
    throw conflict(`More than one job uses the reference ${jobReference}. Give each job a unique reference before uploading.`);
  }
  if (rows[0]) return requireProject(tx, actor, rows[0].id);
  const { rows: created } = await tx.query(
    `insert into projects (org_id, name, job_reference, created_by) values ($1, $2, $3, $4) returning id`,
    [actor.orgId, projectName ?? `Job ${jobReference}`, jobReference, actor.userId],
  );
  const id: string = created[0].id;
  await tx.query(`insert into project_members (org_id, project_id, user_id) values ($1, $2, $3)`, [actor.orgId, id, actor.userId]);
  await recordAudit(tx, actor, {
    eventType: "project.created",
    entityType: "project",
    entityId: id,
    projectId: id,
    metadata: { via: "headless_takeoff" },
  });
  return requireProject(tx, actor, id);
}

/**
 * A run can be replaced until its requests start going out, including RFQs
 * the buyer sent by hand and marked sent. Locks the package's RFQs so a
 * concurrent mark-sent waits for the replacement.
 */
async function isReplaceable(tx: pg.PoolClient, orgId: string, packageId: string, status: RunStatus): Promise<boolean> {
  if (!REPLACEABLE.includes(status)) return false;
  const { rows } = await tx.query(
    `select exists (
              select 1 from rfq_revisions v
                join rfq_sent_attestations a on a.org_id = v.org_id and a.rfq_revision_id = v.id
               where v.org_id = q.org_id and v.rfq_id = q.id
            ) as sent
       from rfqs q
      where q.org_id = $1 and q.package_id = $2
        for share of q`,
    [orgId, packageId],
  );
  return !rows.some((r) => r.sent);
}

/**
 * A new package, or a fresh empty revision of the package a previous takeoff
 * created, replacing its run. A run that has gone to suppliers is never replaced.
 */
async function openDraftForTakeoff(tx: pg.PoolClient, actor: Actor, project: ProjectRef, packageName: string, sha256: string) {
  const { rows } = await tx.query(
    `select id, name from packages where org_id = $1 and project_id = $2 and lower(btrim(name)) = lower($3) for update`,
    [actor.orgId, project.id, packageName],
  );
  if (rows.length > 1) {
    throw conflict(`This job has more than one package named "${packageName}". Use a package name that is unique in the job.`);
  }
  if (!rows[0]) {
    const { id } = await insertPackage(tx, actor, project.id, packageName);
    const { rows: rev } = await tx.query(`select id, revision_no from package_revisions where org_id = $1 and package_id = $2`, [actor.orgId, id]);
    return {
      pkg: { id, name: packageName, project } satisfies PackageRef,
      draft: { id: rev[0].id as string, revisionNo: rev[0].revision_no as number },
      replacing: null,
    };
  }
  const pkg: PackageRef = { id: rows[0].id, name: rows[0].name, project };
  const { rows: live } = await tx.query(
    `select id, status from sourcing_runs where org_id = $1 and package_id = $2 and status <> 'superseded' for update`,
    [actor.orgId, pkg.id],
  );
  if (!live[0]) {
    throw conflict(`Package "${pkg.name}" in this job was set up by hand. Use a different package name for this takeoff.`);
  }
  const replacing = { id: live[0].id as string, status: live[0].status as RunStatus };
  if (!(await isReplaceable(tx, actor.orgId, pkg.id, replacing.status))) {
    throw conflict(`Requests for package "${pkg.name}" have already gone to suppliers, so its takeoff can no longer be replaced.`);
  }
  const { rows: prior } = await tx.query(`select 1 from csv_imports where org_id = $1 and package_id = $2 and content_sha256 = $3`, [
    actor.orgId,
    pkg.id,
    sha256,
  ]);
  if (prior[0]) {
    throw conflict(`This exact file was used for an earlier revision of package "${pkg.name}". Upload the current takeoff instead.`);
  }
  const { rows: latest } = await tx.query(
    `select revision_no, status, lock_version from package_revisions
      where org_id = $1 and package_id = $2 order by revision_no desc limit 1`,
    [actor.orgId, pkg.id],
  );
  if (latest[0].status !== "reviewed") throw conflict(`Package "${pkg.name}" has a draft open. Finish or discard it first.`);
  const revisionNo: number = latest[0].revision_no + 1;
  const { rows: inserted } = await tx.query(
    `insert into package_revisions (org_id, package_id, revision_no, created_by, lock_version)
     values ($1, $2, $3, $4, $5) returning id`,
    [actor.orgId, pkg.id, revisionNo, actor.userId, latest[0].lock_version + 1],
  );
  await recordAudit(tx, actor, {
    eventType: "package.revision_started",
    entityType: "package_revision",
    entityId: inserted[0].id,
    projectId: project.id,
    packageId: pkg.id,
    metadata: { revisionNo, fromRevisionNo: revisionNo - 1, via: "headless_takeoff", replacesRunId: replacing.id },
  });
  return { pkg, draft: { id: inserted[0].id as string, revisionNo }, replacing };
}

type EventActor = { userId: string } | { jobId: string };

export async function recordRunEvent(
  db: Db,
  orgId: string,
  runId: string,
  from: RunStatus | null,
  to: RunStatus,
  by: EventActor,
  reason: string,
): Promise<void> {
  await db.query(
    `insert into sourcing_run_events (org_id, run_id, from_status, to_status, actor_kind, actor_user_id, job_id, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [orgId, runId, from, to, "userId" in by ? "user" : "system", "userId" in by ? by.userId : null, "jobId" in by ? by.jobId : null, reason],
  );
}

/** Reads every fact planning depends on, in a canonical order, so the input hash is stable. */
export async function loadPlanningInput(db: Db, orgId: string, runId: string): Promise<PlanningInput> {
  await db.query(`select pg_advisory_xact_lock_shared(hashtext($1))`, [directoryLockKey(orgId)]);
  const { rows: runRows } = await db.query(
    `select r.package_revision_id, r.delivery_postal_code, r.response_due,
            v.currency, v.need_by, v.delivery_basis, v.delivery_location
       from sourcing_runs r
       join package_revisions v on v.org_id = r.org_id and v.id = r.package_revision_id
      where r.org_id = $1 and r.id = $2`,
    [orgId, runId],
  );
  const run = runRows[0];
  if (!run) throw notFound("Sourcing run");
  const { rows: lineRows } = await db.query(
    `select id, position, source_row_number, item_ref, description, spec, quantity::text as quantity, unit, selected,
            raw_item_ref, raw_spec, raw_description, raw_quantity, raw_unit, source_shape_issue,
            exists (select 1 from takeoff_line_edits e where e.org_id = l.org_id and e.takeoff_line_id = l.id
              and e.field = 'selected' and e.new_value = 'false') as confirmed_exclusion
       from takeoff_lines l where org_id = $1 and package_revision_id = $2 order by position`,
    [orgId, run.package_revision_id],
  );
  const selected = lineRows.filter((l) => l.selected);
  const lookAlikeGroups = new Map<string, string[]>();
  for (const l of selected) {
    const key = lookAlikeKey({ itemRef: l.item_ref, description: l.description, spec: l.spec, unit: l.unit });
    lookAlikeGroups.set(key, [...(lookAlikeGroups.get(key) ?? []), l.id]);
  }
  const lookAlikes = [...lookAlikeGroups.values()].filter((ids) => ids.length > 1);


  const { rows: categoryRows } = await db.query(
    `select c.id, c.code, c.name, coalesce(array_agg(t.term order by t.term) filter (where t.term is not null), '{}') as terms
       from material_categories c
       left join category_match_terms t on t.org_id = c.org_id and t.category_id = c.id
      where c.org_id = $1 and not c.archived
      group by c.id order by c.code`,
    [orgId],
  );
  const { rows: supplierRows } = await db.query(
    `select s.id, s.name,
            (select coalesce(jsonb_agg(jsonb_build_object('categoryId', k.category_id, 'excludedTerms', k.excluded_terms)
                                       order by k.category_id), '[]')
               from supplier_capabilities k
               join material_categories c on c.org_id = k.org_id and c.id = k.category_id and not c.archived
              where k.org_id = s.org_id and k.supplier_id = s.id and k.active) as capabilities,
            (select coalesce(array_agg(a.postal_prefix order by a.postal_prefix), '{}')
               from supplier_service_areas a where a.org_id = s.org_id and a.supplier_id = s.id) as prefixes,
            (select coalesce(jsonb_agg(jsonb_build_object('categoryId', p.category_id, 'preference', p.preference, 'reason', p.reason)
                                       order by p.category_id nulls first, p.preference), '[]')
               from supplier_preferences p where p.org_id = s.org_id and p.supplier_id = s.id) as preferences,
            (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'email', c.email, 'rfqDefault', c.rfq_default)
                                       order by c.id), '[]')
               from supplier_contacts c where c.org_id = s.org_id and c.supplier_id = s.id and not c.archived) as contacts
       from suppliers s
      where s.org_id = $1
        and exists (select 1 from supplier_capabilities k where k.org_id = s.org_id and k.supplier_id = s.id and k.active)
      order by s.id`,
    [orgId],
  );
  const suppliers: PlanningSupplier[] = supplierRows
    .map((s) => ({
      id: s.id,
      name: s.name,
      capabilities: s.capabilities,
      servicePostalPrefixes: s.prefixes,
      preferences: s.preferences,
      contacts: s.contacts,
    }))
    .filter((s) => s.capabilities.length > 0);

  return {
    plannerVersion: PLANNER_VERSION,
    policy: DEFAULT_ROUTING_POLICY,
    job: {
      currency: run.currency,
      needBy: run.need_by,
      deliveryBasis: run.delivery_basis,
      deliveryLocation: run.delivery_location,
      deliveryPostalCode: run.delivery_postal_code,
      responseDue: run.response_due,
    },
    lines: selected.map((l) => ({
      id: l.id,
      position: l.position,
      sourceRowNumber: l.source_row_number,
      itemRef: l.item_ref,
      description: l.description,
      spec: l.spec,
      quantity: trimDecimal(l.quantity),
      unit: l.unit,
    })),
    excludedLines: lineRows
      .filter((l) => !l.selected && !l.confirmed_exclusion)
      .map((l) => {
        const issues = lineIssues({
          itemRef: l.item_ref,
          spec: l.spec,
          rawItemRef: l.raw_item_ref,
          rawSpec: l.raw_spec,
          description: l.description,
          quantity: l.quantity,
          unit: l.unit,
          rawDescription: l.raw_description,
          rawQuantity: l.raw_quantity,
          rawUnit: l.raw_unit,
          shapeIssue: l.source_shape_issue,
        });
        return { id: l.id, position: l.position, sourceRowNumber: l.source_row_number, issues: issues.length > 0 ? issues : ["Taken out of scope"] };
      }),
    lookAlikes,
    categories: categoryRows.map((c) => ({ id: c.id, code: c.code, name: c.name, terms: c.terms })),
    suppliers,
  };
}

/** Planning job: pins the facts, runs the planner, freezes the plan and moves the run on. Idempotent. */
export async function planSourcingRun(tx: pg.PoolClient, job: JobContext): Promise<void> {
  const { rows } = await tx.query(
    `select id, status, project_id, package_id, created_by from sourcing_runs where org_id = $1 and id = $2 for update`,
    [job.orgId, job.runId],
  );
  const run = rows[0];
  if (!run || run.status !== "planning") return;
  const input = await loadPlanningInput(tx, job.orgId, run.id);
  const output = planSourcing(input);
  const next: RunStatus = output.lots.some((l) => l.invitedCount > 0) ? "needs_batch_approval" : "blocked";
  const inputSha256 = canonicalHash(input);
  const outputSha256 = canonicalHash(output);
  await tx.query(
    `update sourcing_runs
        set planner_version = $3, policy_version = $4, input = $5, input_sha256 = $6, output = $7, output_sha256 = $8,
            planned_at = now(), status = $9, updated_at = now()
      where org_id = $1 and id = $2`,
    [job.orgId, run.id, output.plannerVersion, output.policyVersion, JSON.stringify(input), inputSha256, JSON.stringify(output), outputSha256, next],
  );
  await persistPlan(tx, job.orgId, run.id, output);
  const s = output.summary;
  await recordRunEvent(
    tx,
    job.orgId,
    run.id,
    "planning",
    next,
    { jobId: job.jobId },
    next === "needs_batch_approval"
      ? `Plan ready: ${s.lots} lot(s), ${s.suppliersInvited} supplier(s) proposed; waiting for batch approval`
      : "No lot has an eligible supplier; nothing can be requested until routing data is fixed",
  );
  await recordAudit(tx, systemActor(job.orgId, run.created_by), {
    eventType: "sourcing_run.planned",
    entityType: "sourcing_run",
    entityId: run.id,
    projectId: run.project_id,
    packageId: run.package_id,
    metadata: {
      performedBy: "system",
      jobId: job.jobId,
      attempt: job.attempt,
      status: next,
      plannerVersion: output.plannerVersion,
      policyVersion: output.policyVersion,
      inputSha256,
      outputSha256,
      ...s,
    },
  });
}

/** Audit rows need a member; system steps are recorded against the run's creator and marked performedBy: system. */
const systemActor = (orgId: string, userId: string): Actor => ({ orgId, userId, role: "buyer", displayName: "Pier", orgName: "" });

async function persistPlan(tx: pg.PoolClient, orgId: string, runId: string, output: PlanningOutput): Promise<void> {
  const lotIds = new Map<number, string>();
  for (const lot of output.lots) {
    const { rows } = await tx.query(
      `insert into sourcing_lots (org_id, run_id, lot_no, category_id, category_code, category_name, coverage, eligible_count, invited_count)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [orgId, runId, lot.lotNo, lot.categoryId, lot.categoryCode, lot.categoryName, lot.coverage, lot.eligibleCount, lot.invitedCount],
    );
    lotIds.set(lot.lotNo, rows[0].id);
  }
  const lotLines = output.lots.flatMap((lot) =>
    lot.lines.map((l) => ({ lot_id: lotIds.get(lot.lotNo), takeoff_line_id: l.lineId, matched_terms: l.matchedTerms })),
  );
  await tx.query(
    `insert into sourcing_lot_lines (org_id, run_id, lot_id, takeoff_line_id, matched_terms)
     select $1, $2, r.lot_id, r.takeoff_line_id, array(select jsonb_array_elements_text(r.matched_terms))
       from jsonb_to_recordset($3::jsonb) as r(lot_id uuid, takeoff_line_id uuid, matched_terms jsonb)`,
    [orgId, runId, JSON.stringify(lotLines)],
  );
  const candidates = output.lots.flatMap((lot) =>
    lot.candidates.map((c) => ({
      lot_id: lotIds.get(lot.lotNo),
      supplier_id: c.supplierId,
      supplier_name: c.supplierName,
      decision: c.decision,
      rank: c.rank,
      reasons: c.reasons,
      contact_id: c.contact?.id ?? null,
      contact_name: c.contact?.name ?? null,
      contact_email: c.contact?.email ?? null,
    })),
  );
  await tx.query(
    `insert into sourcing_lot_candidates
       (org_id, run_id, lot_id, supplier_id, supplier_name, decision, rank, reasons, contact_id, contact_name, contact_email)
     select $1, $2, r.lot_id, r.supplier_id, r.supplier_name, r.decision, r.rank,
            array(select jsonb_array_elements_text(r.reasons)), r.contact_id, r.contact_name, r.contact_email
       from jsonb_to_recordset($3::jsonb) as r(lot_id uuid, supplier_id uuid, supplier_name text, decision text, rank integer,
                                               reasons jsonb, contact_id uuid, contact_name text, contact_email text)`,
    [orgId, runId, JSON.stringify(candidates)],
  );
  const requests = output.proposedRequests.map((r) => ({
    supplier_id: r.supplierId,
    contact_id: r.contact.id,
    contact_name: r.contact.name,
    contact_email: r.contact.email,
    lot_ids: r.lotNos.map((n) => lotIds.get(n)),
    takeoff_line_ids: r.lineIds,
  }));
  await tx.query(
    `insert into sourcing_proposed_requests
       (org_id, run_id, supplier_id, contact_id, contact_name, contact_email, lot_ids, takeoff_line_ids)
     select $1, $2, r.supplier_id, r.contact_id, r.contact_name, r.contact_email,
            array(select jsonb_array_elements_text(r.lot_ids)::uuid), array(select jsonb_array_elements_text(r.takeoff_line_ids)::uuid)
       from jsonb_to_recordset($3::jsonb) as r(supplier_id uuid, contact_id uuid, contact_name text, contact_email text,
                                               lot_ids jsonb, takeoff_line_ids jsonb)`,
    [orgId, runId, JSON.stringify(requests)],
  );
  const exceptions = output.exceptions.map((e) => ({
    kind: e.kind,
    severity: e.severity,
    takeoff_line_id: e.lineId,
    lot_id: e.lotNo === null ? null : lotIds.get(e.lotNo),
    message: e.message,
    detail: e.detail,
  }));
  await tx.query(
    `insert into sourcing_run_exceptions (org_id, run_id, kind, severity, takeoff_line_id, lot_id, message, detail)
     select $1, $2, r.kind, r.severity, r.takeoff_line_id, r.lot_id, r.message, r.detail
       from jsonb_to_recordset($3::jsonb) as r(kind text, severity text, takeoff_line_id uuid, lot_id uuid, message text, detail jsonb)`,
    [orgId, runId, JSON.stringify(exceptions)],
  );
}

export const planSourcingRunJob: Extract<JobDefinition, { run: unknown }> = {
  run: planSourcingRun,
  async onFinalFailure(tx, job, message) {
    const { rows } = await tx.query(`select status from sourcing_runs where org_id = $1 and id = $2 for update`, [job.orgId, job.runId]);
    if (rows[0]?.status !== "planning") return;
    await tx.query(`update sourcing_runs set status = 'blocked', updated_at = now() where org_id = $1 and id = $2`, [job.orgId, job.runId]);
    await tx.query(
      `insert into sourcing_run_exceptions (org_id, run_id, kind, severity, message, detail)
       values ($1, $2, 'planning_failed', 'blocking', $3, $4)`,
      [job.orgId, job.runId, "Pier could not plan this run after several attempts. Nothing was sent. Re-submit the takeoff once the problem is fixed.", JSON.stringify({ jobId: job.jobId, attempts: job.attempt, error: message })],
    );
    await recordRunEvent(tx, job.orgId, job.runId, "planning", "blocked", { jobId: job.jobId }, "Planning failed after the final retry");
  },
};

export interface RunView {
  id: string;
  status: RunStatus;
  project: ProjectRef;
  packageId: string;
  packageName: string;
  revisionNo: number;
  takeoffSha256: string;
  job: { currency: string; needBy: string; deliveryBasis: DeliveryBasis; deliveryLocation: string | null; deliveryPostalCode: string | null; responseDue: string | null; minComparableOffersPerLot: number };
  plannerVersion: string | null;
  policyVersion: string | null;
  inputSha256: string | null;
  outputSha256: string | null;
  plannedAt: Date | null;
  supersededBy: string | null;
  createdAt: Date;
  plan: PlanningOutput | null;
  lines: { id: string; position: number; sourceRowNumber: number | null; itemRef: string | null; description: string | null; quantity: string | null; unit: string | null; selected: boolean }[];
  exceptions: {
    id: string; kind: string; severity: "blocking" | "warning"; lineId: string | null; lotId: string | null; message: string;
    /** Buyer-facing wording: one takeoff row reference and category display names, never internal codes. */
    displayMessage?: string;
    quoteReview?: { inboundId: string; replyId: string; rfqId: string; reason: string };
    resolution?: string;
  }[];
  events: { from: RunStatus | null; to: RunStatus; actor: string; reason: string; occurredAt: Date }[];
  jobs: { kind: string; status: string; attempts: number; lastError: string | null }[];
  recommendations: RunRecommendation[];
}

const listed = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

function describeScopeIssue(
  e: { kind: string; message: string; detail: { matches?: { categoryId: string; code: string }[]; issues?: string[] } | null },
  line: { source_row_number: number | null; item_ref: string | null; description: string | null } | undefined,
  categories: { id: string; code: string; name: string }[],
) {
  if (!line || !["unclassified_line", "ambiguous_category", "incomplete_line"].includes(e.kind)) return e.message;
  const row = `Takeoff row ${line.source_row_number ?? "?"}: ${line.description ?? line.item_ref ?? "No description"}`;
  if (e.kind === "unclassified_line") return `${row} matches no material category.`;
  if (e.kind === "incomplete_line") return `${row} was not sourced: ${(e.detail?.issues ?? []).join("; ") || "the row is incomplete"}.`;
  const matches = (e.detail?.matches ?? []).map((m) => ({ ...m, name: categories.find((c) => c.id === m.categoryId)?.name ?? "an archived category" }));
  const names = matches.map((m) => matches.filter((other) => other.name === m.name).length > 1
    ? `${m.name} (${m.code.split(".")[0]})` : m.name);
  return `${row} matches ${COUNT_WORDS[names.length] ?? names.length} categories equally: ${listed(names)}.`;
}

/** The run with its decision trace. Cross-tenant and non-member access reads as not found. */
export async function getSourcingRun(actor: Actor, runId: string): Promise<RunView> {
  const db = getPool();
  if (!isUuid(runId)) throw notFound("Sourcing run");
  const { rows } = await db.query(
    `select r.*, p.name as package_name, v.revision_no, v.currency, v.need_by, v.delivery_basis, v.delivery_location
       from sourcing_runs r
       join packages p on p.org_id = r.org_id and p.id = r.package_id
       join package_revisions v on v.org_id = r.org_id and v.id = r.package_revision_id
      where r.org_id = $1 and r.id = $2`,
    [actor.orgId, runId],
  );
  const r = rows[0];
  if (!r) throw notFound("Sourcing run");
  let project: ProjectRef;
  try {
    project = await requireProject(db, actor, r.project_id);
  } catch {
    throw notFound("Sourcing run");
  }
  const [lines, exceptions, events, jobs, recommendations] = await Promise.all([
    db.query(
      `select id, position, source_row_number, item_ref, description, quantity::text as quantity, unit, selected
         from takeoff_lines where org_id = $1 and package_revision_id = $2 order by position`,
      [actor.orgId, r.package_revision_id],
    ),
    db.query(
      `select e.id::text as id, e.kind, e.severity, e.takeoff_line_id, e.lot_id,
              case when s.id is not null then 'The response deadline passed for ' || f.reference || ' (' || s.name || ').'
                   else e.message end as message,
              e.inbound_message_id, e.detail,
              case when e.kind = 'contact_archived' and exists (
                select 1 from sourcing_batch_approvals b
                  join sourcing_batch_items i on i.org_id = b.org_id and i.approval_id = b.id
                 where b.org_id = e.org_id and b.run_id = e.run_id and b.status <> 'invalidated' and b.created_at >= e.created_at
                   and i.supplier_id::text = e.detail->>'supplierId' and i.contact_id::text <> e.detail->>'contactId')
                then 'A replacement batch with an active contact was prepared. This exception no longer holds the run.'
              end as resolution
         from sourcing_run_exceptions e
         left join rfqs f on e.kind = 'rfq_overdue' and f.org_id = e.org_id and f.package_id = $3
           and f.id::text = e.detail->>'rfqId'
         left join suppliers s on s.org_id = f.org_id and s.id = f.supplier_id
        where e.org_id = $1 and e.run_id = $2
          and (e.kind <> 'inbound_processing_failed' or exists (
            select 1 from inbound_delivery_failures f where f.org_id = e.org_id and f.exception_id = e.id))
        order by e.id`,
      [actor.orgId, runId, r.package_id],
    ),
    db.query(
      `select e.from_status, e.to_status, e.actor_kind, u.display_name, e.reason, e.occurred_at
         from sourcing_run_events e left join users u on u.id = e.actor_user_id
        where e.org_id = $1 and e.run_id = $2 order by e.id`,
      [actor.orgId, runId],
    ),
    db.query(`select kind, status, attempts, last_error from workflow_jobs where org_id = $1 and run_id = $2 order by created_at, id`, [
      actor.orgId,
      runId,
    ]),
    db.query<RunRecommendation>(
      `select id, version_no as "versionNo", trigger_kind as "triggerKind", facts_version as "factsVersion",
              input_sha256 as "inputSha256", plan_status as "planStatus",
              min_comparable_offers_per_lot as "minComparableOffersPerLot", lot_evidence as "lotEvidence",
              result, created_at as "createdAt"
         from sourcing_run_recommendations where org_id = $1 and run_id = $2 order by version_no`,
      [actor.orgId, runId],
    ),
  ]);
  return {
    id: r.id,
    status: r.status,
    project,
    packageId: r.package_id,
    packageName: r.package_name,
    revisionNo: r.revision_no,
    takeoffSha256: r.takeoff_sha256,
    job: {
      currency: r.currency,
      needBy: r.need_by,
      deliveryBasis: r.delivery_basis,
      deliveryLocation: r.delivery_location,
      deliveryPostalCode: r.delivery_postal_code,
      responseDue: r.response_due,
      minComparableOffersPerLot: r.min_comparable_offers_per_lot,
    },
    plannerVersion: r.planner_version,
    policyVersion: r.policy_version,
    inputSha256: r.input_sha256,
    outputSha256: r.output_sha256,
    plannedAt: r.planned_at,
    supersededBy: r.superseded_by,
    createdAt: r.created_at,
    plan: r.output,
    lines: lines.rows.map((l) => ({
      id: l.id,
      position: l.position,
      sourceRowNumber: l.source_row_number,
      itemRef: l.item_ref,
      description: l.description,
      quantity: l.quantity === null ? null : trimDecimal(l.quantity),
      unit: l.unit,
      selected: l.selected,
    })),
    exceptions: exceptions.rows.map((e) => ({
      id: e.id, kind: e.kind, severity: e.severity, lineId: e.takeoff_line_id, lotId: e.lot_id, message: e.message,
      displayMessage: describeScopeIssue(e, lines.rows.find((l) => l.id === e.takeoff_line_id), (r.input as PlanningInput | null)?.categories ?? []),
      ...(e.resolution && { resolution: e.resolution }),
      ...(e.kind === "quote_extraction_needs_review" && {
        quoteReview: { inboundId: e.inbound_message_id, replyId: e.detail.replyId, rfqId: e.detail.rfqId, reason: e.detail.reason },
      }),
    })),
    events: events.rows.map((e) => ({
      from: e.from_status,
      to: e.to_status,
      actor: e.actor_kind === "system" ? "Pier (system)" : e.display_name,
      reason: e.reason,
      occurredAt: e.occurred_at,
    })),
    jobs: jobs.rows.map((j) => ({ kind: j.kind, status: j.status, attempts: j.attempts, lastError: j.last_error })),
    recommendations: recommendations.rows,
  };
}

export interface ReplayResult {
  identical: boolean;
  plannerVersion: string;
  pinnedOutputSha256: string;
  replayedOutputSha256: string | null;
  /** Set when the run cannot be replayed by this build (its planner version is retired). */
  reason: string | null;
}

/**
 * Re-runs the planner on the run's pinned input and checks the result is
 * byte-identical to the frozen plan. Reads no current routing data.
 */
export async function replaySourcingRun(actor: Actor, runId: string): Promise<ReplayResult> {
  const view = await getSourcingRun(actor, runId);
  if (!view.plannedAt) throw conflict("This run has not been planned yet, so there is nothing to replay.");
  const { rows } = await getPool().query(`select input, output_sha256, planner_version from sourcing_runs where org_id = $1 and id = $2`, [
    actor.orgId,
    runId,
  ]);
  const pinned = rows[0];
  if (pinned.planner_version !== PLANNER_VERSION) {
    return {
      identical: false,
      plannerVersion: pinned.planner_version,
      pinnedOutputSha256: pinned.output_sha256,
      replayedOutputSha256: null,
      reason: `Planned with ${pinned.planner_version}; this build runs ${PLANNER_VERSION}`,
    };
  }
  const replayed = canonicalHash(planSourcing(pinned.input as PlanningInput));
  return {
    identical: replayed === pinned.output_sha256,
    plannerVersion: pinned.planner_version,
    pinnedOutputSha256: pinned.output_sha256,
    replayedOutputSha256: replayed,
    reason: null,
  };
}
