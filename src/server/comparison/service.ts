import { createHash } from "node:crypto";
import { z } from "zod";
import { requirePackage, type PackageRef } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { trimDecimal } from "../packages/service";
import { DELIVERY_BASES } from "../packages/options";
import { ADJUSTMENTS, LEAD_TIME_TRIGGERS, type AdjustmentKey } from "../quotes/options";
import { classifyChoice, COMPARATOR_VERSION, type ComparatorInput, type ComparisonResult, type OfferInput, type QuoteInput } from "./comparator";
import { PreviewCache } from "./preview-cache";
import { DEFAULT_PLAN_POLICY, SOURCING_PLAN_VERSION, type PlanPolicy } from "./sourcing-plan";
import { ComparisonUnavailable, compareInWorker, decodeComparison } from "./worker";

type Pin = { rfqId: string; rfqRevisionId: string; replyStatus: OfferInput["replyStatus"]; quoteRevisionId: string | null };

interface Built {
  packageRevisionId: string;
  input: ComparatorInput & { evaluatedAt: string };
  pins: Pin[];
  /** Stable across reloads within a UTC day; the preview pins the first evaluation instant. */
  factsVersion: string;
}

const today = () => new Date().toISOString().slice(0, 10);
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const dec = (v: string | null) => (v === null ? null : trimDecimal(v));

type ComparisonScope = { runId: string; packageRevisionId: string; rfqRevisionIds: string[] };

async function currentPins(db: Db, orgId: string, packageId: string, scope?: ComparisonScope) {
  const { rows: revs } = await db.query(
    `select id, revision_no, currency, need_by::text as need_by, delivery_basis, delivery_location, delivery_notes from package_revisions
      where org_id = $1 and package_id = $2 and ($3::uuid is null or id = $3)
        and status = 'reviewed' order by revision_no desc limit 1`,
    [orgId, packageId, scope?.packageRevisionId ?? null],
  );
  const { rows } = await db.query(
    `select r.id, r.reference, s.id as supplier_id, s.name, v.id as rfq_revision_id, v.revision_no, v.package_revision_id, v.need_by::text as need_by, v.delivery_basis, v.delivery_location, v.delivery_notes,
            -- A later decline or no bid on the current RFQ revision withdraws its active quote,
            -- even if a replacement is waiting for review.
            coalesce(
              (select p.status from rfq_replies p
                where p.org_id = r.org_id and p.rfq_id = r.id and p.status <> 'received'
                  and p.rfq_revision_id = v.id and ar.rfq_revision_id = v.id
                  and (p.stated_replied_at, p.created_at) > (ar.stated_replied_at, ar.created_at)
                order by p.stated_replied_at desc, p.created_at desc, p.id limit 1),
              case when aq.id is not null then 'received' end,
              (select p.status from rfq_replies p where p.org_id = r.org_id and p.rfq_id = r.id and p.rfq_revision_id = v.id
                order by p.stated_replied_at desc, p.created_at desc, p.id limit 1),
              'awaiting') as reply_status,
            aq.id as quote_id,
            exists (select 1 from inbound_delivery_failures f
                     where f.org_id = r.org_id and f.correlated_run_id = $4 and f.correlated_rfq_id = r.id) as reply_ingestion_pending
       from rfqs r
       left join quote_revisions aq on aq.org_id = r.org_id and aq.rfq_id = r.id and aq.is_active
       left join rfq_replies ar on ar.org_id = aq.org_id and ar.id = aq.reply_id
       join suppliers s on s.org_id = r.org_id and s.id = r.supplier_id
       join rfq_revisions v on v.org_id = r.org_id and v.rfq_id = r.id and v.status = 'marked_sent'
      where r.org_id = $1 and r.package_id = $2 and ($3::uuid[] is null or v.id = any($3))
      order by lower(s.name), r.id`,
    [orgId, packageId, scope?.rfqRevisionIds ?? null, scope?.runId ?? null],
  );
  return { revision: revs[0] ?? null, rfqs: rows };
}

/** Reads every reviewed input for the package and shapes it for the comparator. Null until a scope is reviewed. */
export async function buildComparison(
  db: Db, orgId: string, pkg: Pick<PackageRef, "id" | "name"> & { project: { name: string } },
  options: { scope?: ComparisonScope; now?: Date; sourcingPlanPolicy?: PlanPolicy } = {},
): Promise<Built | null> {
  const packageId = pkg.id;
  const { revision, rfqs } = await currentPins(db, orgId, packageId, options.scope);
  if (!revision) return null;
  const { rows: requested } = await db.query(
    `select id, position, item_ref, description, spec, quantity::text as quantity, unit
       from takeoff_lines where org_id = $1 and package_revision_id = $2 and selected order by position`,
    [orgId, revision.id],
  );
  const { rows: unresolved } = await db.query<{ row_number: number }>(
    `select coalesce(l.source_row_number, l.position) as row_number
       from takeoff_lines l
      where l.org_id = $1 and l.package_revision_id = $2 and not l.selected
        and exists (select 1 from sourcing_runs r where r.org_id = l.org_id and r.package_revision_id = l.package_revision_id)
        and not exists (
          select 1 from takeoff_line_edits e
          where e.org_id = l.org_id and e.takeoff_line_id = l.id
            and e.field = 'selected' and e.new_value = 'false' and e.edited_by is not null
        )
      order by l.position`,
    [orgId, revision.id],
  );
  const { rows: asked } = await db.query(
    `select rfq_revision_id, takeoff_line_id from rfq_lines where org_id = $1 and rfq_revision_id = any($2::uuid[]) order by position`,
    [orgId, rfqs.map((r) => r.rfq_revision_id)],
  );
  const quoteIds = rfqs.map((r) => r.quote_id).filter(Boolean);
  const { rows: quotes } = await db.query(
    `select q.*, q.quote_date::text as quote_date_text, q.valid_until::text as valid_until_text,
            q.delivery_latest_date::text as delivery_latest_date_text,
            u.display_name as reviewed_by_name, a.original_filename
       from quote_revisions q
       left join users u on u.id = q.reviewed_by
       left join artifacts a on a.org_id = q.org_id and a.id = q.artifact_id
      where q.org_id = $1 and q.id = any($2::uuid[])`,
    [orgId, quoteIds],
  );
  const { rows: lines } = await db.query(
    `select l.quote_revision_id, l.position, l.description, l.supplier_item_ref, l.quantity::text as quantity, l.unit,
            l.unit_price::text as unit_price, l.quoted_line_total::text as quoted_line_total, l.is_alternate, l.source_ref,
            m.status as match_status, rl.takeoff_line_id, m.conversion_factor::text as conversion_factor, m.conversion_evidence,
            m.substitution, m.substitution_decided_by, m.substitution_note
       from quote_lines l
       left join quote_line_matches m on m.org_id = l.org_id and m.quote_line_id = l.id
       left join rfq_lines rl on rl.org_id = m.org_id and rl.id = m.rfq_line_id
      where l.org_id = $1 and l.quote_revision_id = any($2::uuid[])
      order by l.quote_revision_id, l.position`,
    [orgId, quoteIds],
  );

  const quoteFor = (rfq: (typeof rfqs)[number]): QuoteInput | null => {
    const q = quotes.find((x) => x.id === rfq.quote_id);
    if (!q) return null;
    const adjustments = {} as QuoteInput["adjustments"];
    for (const key of ADJUSTMENTS) adjustments[key] = { status: q[`${key}_status`], amount: dec(q[`${key}_amount`]) };
    return {
      id: q.id,
      revisionNo: q.revision_no,
      answersCurrentRfqRevision: q.rfq_revision_id === rfq.rfq_revision_id,
      supplierQuoteRef: q.supplier_quote_ref,
      quoteDate: q.quote_date_text,
      validUntil: q.valid_until_text,
      currency: q.currency,
      taxBasis: q.tax_basis,
      adjustments,
      quotedTotal: dec(q.quoted_total),
      leadTimeDays: q.lead_time_days,
      leadTimeTrigger: q.lead_time_trigger,
      leadTimeSource: q.lead_time_source,
      ...(q.delivery_latest_date_text && q.delivery_commitment_source && {
        deliveryCommitment: { latestDate: q.delivery_latest_date_text, sourceRef: q.delivery_commitment_source },
      }),
      paymentTerms: q.payment_terms,
      deliveryTerms: q.delivery_terms,
      evidence: { kind: q.source_kind, artifactId: q.artifact_id, filename: q.original_filename, sourceRef: q.source_ref },
      reviewedByName: q.automatic_parser ? "Pier (validated extraction)" : q.reviewed_by_name,
      lines: lines
        .filter((l) => l.quote_revision_id === q.id)
        .map((l) => ({
          position: l.position,
          description: l.description,
          supplierItemRef: l.supplier_item_ref,
          quantity: trimDecimal(l.quantity),
          unit: l.unit,
          unitPrice: trimDecimal(l.unit_price),
          quotedLineTotal: dec(l.quoted_line_total),
          isAlternate: l.is_alternate,
          sourceRef: l.source_ref,
          match: l.match_status
            ? {
                status: l.match_status,
                requestedId: l.takeoff_line_id,
                conversionFactor: dec(l.conversion_factor),
                conversionEvidence: l.conversion_evidence,
                substitution: l.substitution,
                substitutionDecidedBy: l.substitution_decided_by,
                substitutionNote: l.substitution_note,
              }
            : null,
        })),
    };
  };

  const evaluatedAt = (options.now ?? new Date()).toISOString();
  const facts: Omit<ComparatorInput, "asOfDate" | "evaluatedAt"> = {
    packageName: pkg.name,
    projectName: pkg.project.name,
    scopeRevisionNo: revision.revision_no,
    ...(unresolved.length > 0 && { unacknowledgedScopeRows: unresolved.map((row) => row.row_number) }),
    currency: revision.currency,
    needBy: revision.need_by,
    ...(revision.delivery_basis && { packageDelivery: {
      deliveryBasis: revision.delivery_basis, deliveryLocation: revision.delivery_location, deliveryNotes: revision.delivery_notes,
    } }),
    sourcingPlanPolicy: options.sourcingPlanPolicy ?? DEFAULT_PLAN_POLICY,
    requested: requested.map((r) => ({
      id: r.id,
      position: r.position,
      itemRef: r.item_ref,
      description: r.description,
      spec: r.spec,
      quantity: trimDecimal(r.quantity),
      unit: r.unit,
    })),
    offers: rfqs.map((r) => ({
      rfqId: r.id,
      rfqReference: r.reference,
      rfqRevisionNo: r.revision_no,
      supplierName: r.name,
      supplierId: r.supplier_id,
      needBy: r.need_by,
      deliveryBasis: r.delivery_basis,
      deliveryLocation: r.delivery_location,
      deliveryNotes: r.delivery_notes,
      scopeCurrent: r.package_revision_id === revision.id,
      askedIds: asked.filter((a) => a.rfq_revision_id === r.rfq_revision_id).map((a) => a.takeoff_line_id),
      replyStatus: r.reply_status,
      ...(r.reply_ingestion_pending && { replyIngestionPending: true }),
      quote: quoteFor(r),
    })),
  };
  const pins: Pin[] = rfqs.map((r) => ({ rfqId: r.id, rfqRevisionId: r.rfq_revision_id, replyStatus: r.reply_status, quoteRevisionId: r.quote_id }));
  const dated = { ...facts, asOfDate: evaluatedAt.slice(0, 10) };
  return {
    packageRevisionId: revision.id, input: { ...dated, evaluatedAt }, pins,
    factsVersion: sha256(JSON.stringify({
      comparator: COMPARATOR_VERSION, solver: SOURCING_PLAN_VERSION,
      orgId, packageId: pkg.id, packageRevisionId: revision.id, pins, input: options.scope ? facts : dated,
    })),
  };
}

type PreviewResult = { input: Built["input"]; result: ComparisonResult; inputVersion: string };
const shared = globalThis as typeof globalThis & {
  pierPackedComparisonPreviews?: { ready: PreviewCache; pending: Map<string, Promise<PreviewResult>> };
};
const previews = shared.pierPackedComparisonPreviews ??= { ready: new PreviewCache(), pending: new Map() };

async function preparePreview(orgId: string, built: Built): Promise<PreviewResult> {
  const existing = previews.pending.get(built.factsVersion);
  if (existing) return existing;
  const pending = (async () => {
    const cached = previews.ready.get(built.factsVersion);
    if (cached) return {
      input: { ...built.input, evaluatedAt: cached.evaluatedAt },
      result: await decodeComparison(cached.packedResult), inputVersion: cached.inputVersion,
    };
    const packed = await compareInWorker(orgId, built.input);
    const result = await decodeComparison(packed);
    const saved = previews.ready.set(built.factsVersion, built.input.evaluatedAt, packed);
    if (!saved) throw new ComparisonUnavailable("This comparison is too large to retain for review.");
    return { input: built.input, result, inputVersion: saved.inputVersion };
  })();
  previews.pending.set(built.factsVersion, pending);
  try {
    return await pending;
  } finally {
    previews.pending.delete(built.factsVersion);
  }
}

export interface RecommendationSummary {
  id: string;
  snapshotId: string;
  outcome: "selected" | "override" | "insufficient_evidence";
  selectedSupplierName: string | null;
  rationale: string;
  reviewedByName: string;
  reviewedAt: Date;
  /** Why this decision no longer matches the current reviewed inputs. Empty when it is current. */
  staleReasons: string[];
}

/** Derived, never stored: what has changed since a snapshot was taken. */
function staleReasons(snapshot: { packageRevisionId: string; input: ComparatorInput; pins: Pin[]; selectedRfqId: string | null; planRfqIds: string[] }, now: Awaited<ReturnType<typeof currentPins>>): string[] {
  const reasons: string[] = [];
  if (now.revision && now.revision.id !== snapshot.packageRevisionId) reasons.push(`The scope was reviewed again (now revision ${now.revision.revision_no}).`);
  const name = new Map(snapshot.input.offers.map((o) => [o.rfqId, o.supplierName]));
  for (const pin of snapshot.pins) {
    const cur = now.rfqs.find((r) => r.id === pin.rfqId);
    const who = name.get(pin.rfqId) ?? "A supplier";
    if (!cur) continue;
    if (cur.quote_id !== pin.quoteRevisionId) reasons.push(`${who}: a different quote revision has been reviewed since.`);
    else if (cur.rfq_revision_id !== pin.rfqRevisionId) reasons.push(`${who}: a newer RFQ revision has been sent since.`);
    else if (cur.reply_status !== pin.replyStatus) reasons.push(`${who}: a new reply has been recorded since.`);
  }
  for (const cur of now.rfqs) if (!snapshot.pins.some((p) => p.rfqId === cur.id)) reasons.push(`${cur.name}: an RFQ has been sent since.`);
  const asOfDate = today();
  const planRfqIds = new Set(snapshot.planRfqIds);
  for (const { rfqId, quote, supplierName } of snapshot.input.offers) {
    if (!quote?.validUntil || quote.validUntil >= asOfDate) continue;
    if (rfqId === snapshot.selectedRfqId) reasons.push(`The chosen quote expired on ${quote.validUntil}.`);
    else if (planRfqIds.has(rfqId)) reasons.push(`${supplierName}: a package-plan quote expired on ${quote.validUntil}.`);
  }
  return reasons;
}

async function history(db: Db, actor: Actor, packageId: string, now: Awaited<ReturnType<typeof currentPins>>): Promise<RecommendationSummary[]> {
  const { rows } = await db.query(
    `select c.id, c.snapshot_id, c.outcome, c.selected_rfq_id, c.rationale, c.reviewed_at, u.display_name,
            s.package_revision_id, s.input,
            array(select jsonb_array_elements(
              coalesce(s.result #> '{sourcingPlan,best,offers}', '[]'::jsonb) ||
              coalesce(s.result #> '{sourcingPlan,fasterAlternative,plan,offers}', '[]'::jsonb)
            ) ->> 'rfqId') as plan_rfq_ids,
            (select coalesce(json_agg(json_build_object('rfqId', i.rfq_id, 'rfqRevisionId', i.rfq_revision_id,
                      'replyStatus', i.reply_status, 'quoteRevisionId', i.quote_revision_id)), '[]'::json)
               from comparison_snapshot_inputs i where i.org_id = s.org_id and i.snapshot_id = s.id) as pins
       from recommendations c
       join comparison_snapshots s on s.org_id = c.org_id and s.id = c.snapshot_id
       join users u on u.id = c.reviewed_by
      where c.org_id = $1 and c.package_id = $2
      order by c.reviewed_at desc, c.id`,
    [actor.orgId, packageId],
  );
  return rows.map((r) => {
    const input = r.input as ComparatorInput;
    return {
      id: r.id,
      snapshotId: r.snapshot_id,
      outcome: r.outcome,
      selectedSupplierName: input.offers.find((o) => o.rfqId === r.selected_rfq_id)?.supplierName ?? null,
      rationale: r.rationale,
      reviewedByName: r.display_name,
      reviewedAt: r.reviewed_at,
      staleReasons: staleReasons({ packageRevisionId: r.package_revision_id, input, pins: r.pins, selectedRfqId: r.selected_rfq_id, planRfqIds: r.plan_rfq_ids }, now),
    };
  });
}

export interface ComparisonPreview {
  pkg: PackageRef;
  /** Null until the package has a reviewed scope, or if the comparison could not complete. */
  comparison: PreviewResult | null;
  comparisonUnavailable: string | null;
  /** RFQs that exist but have not been marked sent, so are not part of the comparison. */
  unsentRfqs: number;
  /** Latest first. */
  recommendations: RecommendationSummary[];
}

/** A live comparison of the package's current reviewed inputs, cached temporarily in this process. */
export async function previewComparison(actor: Actor, packageId: string): Promise<ComparisonPreview> {
  const db = getPool();
  const pkg = await requirePackage(db, actor, packageId);
  const built = await buildComparison(db, actor.orgId, pkg);
  const now = await currentPins(db, actor.orgId, pkg.id);
  const { rows } = await db.query(
    `select count(*)::int as n from rfqs r where r.org_id = $1 and r.package_id = $2 and not exists (
       select 1 from rfq_revisions v where v.org_id = r.org_id and v.rfq_id = r.id and v.status = 'marked_sent')`,
    [actor.orgId, pkg.id],
  );
  let comparison: ComparisonPreview["comparison"] = null;
  let comparisonUnavailable = null;
  if (built) {
    try {
      comparison = await preparePreview(actor.orgId, built);
    } catch (error) {
      if (!(error instanceof ComparisonUnavailable)) throw error;
      comparisonUnavailable = error.message;
    }
  }
  return {
    pkg,
    comparison,
    comparisonUnavailable,
    unsentRfqs: rows[0].n,
    recommendations: await history(db, actor, pkg.id, now),
  };
}

const decisionSchema = z.object({
  decision: z.enum(["choose", "insufficient_evidence"], { message: "Choose a supplier, or record that the evidence is insufficient" }),
  rfqId: z.string().optional(),
  rationale: z
    .string({ message: "Give your reasons" })
    .transform((v) => v.replace(/\u0000/g, "").trim())
    .pipe(z.string().min(1, "Give your reasons").max(4000, "Keep the reasons under 4000 characters")),
});

/**
 * Records the buyer's reviewed decision with an immutable snapshot of exactly what was compared.
 * This is an internal record: it does not award, order, or tell any supplier anything.
 */
export async function reviewRecommendation(
  actor: Actor,
  packageId: string,
  inputVersion: string,
  input: { decision: unknown; rfqId?: unknown; rationale: unknown },
): Promise<{ recommendationId: string; snapshotId: string; outcome: RecommendationSummary["outcome"] }> {
  return withTx(async (tx) => {
    const pkg = await requirePackage(tx, actor, packageId);
    const parsed = decisionSchema.safeParse(input);
    if (!parsed.success) {
      const errors: Record<string, string> = {};
      for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? "_form")] ??= issue.message;
      throw invalid("Check the decision", errors);
    }
    const d = parsed.data;
    // Serialise decisions on one package, then check that the reviewed inputs are still current.
    await tx.query(`select 1 from packages where org_id = $1 and id = $2 for update`, [actor.orgId, pkg.id]);
    const built = await buildComparison(tx, actor.orgId, pkg);
    if (!built) throw conflict("Review the package scope before recording a decision.");
    const reviewed = previews.ready.get(built.factsVersion);
    if (!reviewed || reviewed.inputVersion !== inputVersion) {
      throw conflict("This comparison is no longer current or available. Reload to review it before recording a decision.");
    }
    const result = await decodeComparison(reviewed.packedResult);

    let outcome: RecommendationSummary["outcome"] = "insufficient_evidence";
    let selectedRfqId: string | null = null;
    if (d.decision === "choose") {
      const kind = d.rfqId ? classifyChoice(result, d.rfqId) : null;
      if (!kind) throw invalid("Check the decision", { rfqId: "Choose a supplier with a reviewed quote" });
      outcome = kind;
      selectedRfqId = d.rfqId!;
    }

    const pinnedInput = JSON.stringify({ ...built.input, evaluatedAt: reviewed.evaluatedAt });
    const inputSha256 = sha256(pinnedInput);
    const { rows: snap } = await tx.query(
      `insert into comparison_snapshots (org_id, package_id, package_revision_id, comparator_version, as_of, input, input_sha256, result, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [actor.orgId, pkg.id, built.packageRevisionId, result.comparatorVersion, reviewed.evaluatedAt, pinnedInput, inputSha256, JSON.stringify(result), actor.userId],
    );
    const snapshotId: string = snap[0].id;
    for (const pin of built.pins) {
      await tx.query(
        `insert into comparison_snapshot_inputs (org_id, snapshot_id, rfq_id, rfq_revision_id, reply_status, quote_revision_id)
         values ($1, $2, $3, $4, $5, $6)`,
        [actor.orgId, snapshotId, pin.rfqId, pin.rfqRevisionId, pin.replyStatus, pin.quoteRevisionId],
      );
    }
    const { rows } = await tx.query(
      `insert into recommendations (org_id, package_id, snapshot_id, outcome, selected_rfq_id, rationale, reviewed_by)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [actor.orgId, pkg.id, snapshotId, outcome, selectedRfqId, d.rationale, actor.userId],
    );
    await recordAudit(tx, actor, {
      eventType: "recommendation.reviewed",
      entityType: "recommendation",
      entityId: rows[0].id,
      projectId: pkg.project.id,
      packageId: pkg.id,
      metadata: { snapshotId, outcome, selectedRfqId, inputSha256, comparatorVersion: COMPARATOR_VERSION, summaryKind: result.summary.kind },
    });
    return { recommendationId: rows[0].id, snapshotId, outcome };
  });
}

export interface SnapshotView {
  id: string;
  pkg: PackageRef;
  asOf: Date;
  comparatorVersion: string;
  inputSha256: string;
  input: ComparatorInput;
  result: ComparisonResult;
  recommendation: RecommendationSummary & { selectedRfqId: string | null };
  /** True when a later decision exists for the package. */
  replaced: boolean;
}

async function loadSnapshot(db: Db, actor: Actor, snapshotId: string): Promise<SnapshotView> {
  if (!isUuid(snapshotId)) throw notFound("Comparison");
  const { rows } = await db.query(`select package_id from comparison_snapshots where org_id = $1 and id = $2`, [actor.orgId, snapshotId]);
  if (!rows[0]) throw notFound("Comparison");
  let pkg: PackageRef;
  try {
    pkg = await requirePackage(db, actor, rows[0].package_id);
  } catch {
    throw notFound("Comparison");
  }
  const { rows: snaps } = await db.query(
    `select s.as_of, s.comparator_version, s.input_sha256, s.input, s.result, c.selected_rfq_id
       from comparison_snapshots s join recommendations c on c.org_id = s.org_id and c.snapshot_id = s.id
      where s.org_id = $1 and s.id = $2`,
    [actor.orgId, snapshotId],
  );
  const s = snaps[0];
  if (!s) throw notFound("Comparison");
  const all = await history(db, actor, pkg.id, await currentPins(db, actor.orgId, pkg.id));
  const index = all.findIndex((r) => r.snapshotId === snapshotId);
  return {
    id: snapshotId,
    pkg,
    asOf: s.as_of,
    comparatorVersion: s.comparator_version,
    inputSha256: s.input_sha256,
    input: s.input,
    result: s.result,
    recommendation: { ...all[index]!, selectedRfqId: s.selected_rfq_id },
    replaced: index > 0,
  };
}

/** A reviewed comparison exactly as it was decided, with a derived note on what has changed since. */
export async function getSnapshot(actor: Actor, snapshotId: string): Promise<SnapshotView> {
  return loadSnapshot(getPool(), actor, snapshotId);
}

/** Neutralises spreadsheet formulas: untrusted text never starts a cell with =, +, -, @, tab or return. */
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (typeof value !== "number" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

const MANUAL_DECISION = "Manual single-supplier decision";
const OUTCOMES = { selected: "Supplier chosen", override: "Supplier chosen as an override", insufficient_evidence: "Insufficient evidence to choose" } as const;
const STATES = { comparable: "Comparable", not_comparable: "Not ranked", no_quote: "No reviewed quote" } as const;
const CELLS = {
  covered: "Covered",
  partial: "Partial quantity",
  excess: "More than requested",
  missing: "Not quoted",
  not_asked: "Not requested from this supplier",
  unclear: "Unclear match",
  alternate_only: "Alternate only",
  substitution_pending: "Substitution not decided",
  substitution_rejected: "Substitution rejected",
  invalid_conversion: "No evidenced unit conversion",
  split: "Spread over several quote lines",
} as const;
const REPLIES = { awaiting: "Awaiting reply", declined: "Declined", no_bid: "No bid", received: "Quote received" } as const;
const EVIDENCE = { artifact: "File", pasted_excerpt: "Pasted text", human_entry: "Entered by a person" } as const;
export const EXPORT_NOTICE = "Internal only — not an award or purchase order";
export const COMPARISON_LABELS = { MANUAL_DECISION, OUTCOMES, STATES, CELLS, REPLIES, EVIDENCE };

/** The reviewed snapshot as CSV, built only from its pinned values, so a later rename or edit cannot change it. It never reruns the comparison. */
export function renderSnapshotCsv(view: SnapshotView): string {
  const { input, result, recommendation: rec } = view;
  const rows: (string | number | null)[][] = [];
  const offer = new Map(input.offers.map((o) => [o.rfqId, o]));
  const adj = (o: ComparisonResult["offers"][number], key: AdjustmentKey) => {
    const a = o.adjustments[key];
    if (o.state === "no_quote") return "";
    return a.status === "known" ? (a.counted ? a.amount : `${a.amount} (already in prices)`) : a.status === "unknown" ? "Not stated" : "Does not apply";
  };

  rows.push([EXPORT_NOTICE]);
  rows.push(["Package", input.packageName], ["Project", input.projectName], ["Scope revision", input.scopeRevisionNo], ["Currency", input.currency]);
  rows.push(["Need-by date", input.needBy], ["Compared as of", view.asOf.toISOString()], ["Comparison rules version", view.comparatorVersion]);
  rows.push(["Snapshot", view.id], ["Input SHA-256", view.inputSha256]);
  rows.push([MANUAL_DECISION, OUTCOMES[rec.outcome]], ["Chosen supplier", rec.selectedSupplierName], ["Reasons", rec.rationale]);
  rows.push(["Reviewed by", rec.reviewedByName], ["Reviewed at", rec.reviewedAt.toISOString()]);
  const plan = result.sourcingPlan;
  if (!plan) {
    rows.push([], ["SUMMARY"]);
    for (const line of [...result.summary.statements, result.summary.schedule]) rows.push([line]);
  }
  if (plan) {
    rows.push([], ["PACKAGE SOURCING PLAN"], ["Status", plan.status], ["Notices", plan.notices.join(", ")]);
    rows.push(["Solver version", plan.version], ["Expansions", plan.search.expansions], ["Search limit", plan.policy.maxExpansions],
      ["Search limit hit", plan.search.boundHit ? "Yes" : "No"]);
    if (plan.best) {
      rows.push(["Best known landed total", plan.best.landedTotal, plan.currency], ["Suppliers in plan", plan.best.supplierCount]);
      rows.push(["Supplier", "RFQ", "Quote revision", "Requested line", "Quantity", "Unit", "Line amount", "Quote evidence", "Line evidence"]);
      for (const o of plan.best.offers) for (const { requested, quoteLine } of o.assignments) {
        rows.push([o.supplierName, o.rfqId, o.quoteRevisionId, requested.position, requested.quantity, requested.unit, quoteLine.amount,
          o.evidence.sourceRef, quoteLine.sourceRef]);
      }
    }
    rows.push(["RFQ", "Plan decision", "Issues", "Lowest complete plan found using quote"]);
    for (const o of plan.offers) rows.push([o.rfqId, o.decision, o.issues.join(", "), o.lowestCompletePlanTotal]);
    const linePositions = (lines: typeof plan.coverage) => lines
      .map((line) => input.requested.find(({ id }) => id === line.requestedId)?.position).join(", ");
    rows.push(["Uncovered requested lines", linePositions(plan.coverage.filter((line) => !line.eligibleRfqIds.length && !line.pendingDeliveryRfqIds?.length))]);
    const pending = plan.coverage.filter((line) => !line.eligibleRfqIds.length && line.pendingDeliveryRfqIds?.length);
    if (pending.length) rows.push(["Awaiting delivery commitments", linePositions(pending)]);
  }

  rows.push([], ["SUPPLIERS"]);
  rows.push([
    "Supplier", "RFQ", "RFQ revision", "Reply", "Quote revision", "Supplier quote no.", "Status", "Landed total", "Covered lines subtotal",
    "Freight", "Tax", "Other fees", "Discount", "Total includes tax", "Valid until", "Lead time (days)", "Lead time starts", "Lead time source",
    "Payment terms", "Delivery asked for", "Delivery terms", "Evidence", "Quote reviewed by", "Why not ranked", "Notes",
  ]);
  for (const o of result.offers) {
    const i = offer.get(o.rfqId)!;
    const q = i.quote;
    rows.push([
      i.supplierName, i.rfqReference, i.rfqRevisionNo, REPLIES[i.replyStatus], q?.revisionNo ?? null, q?.supplierQuoteRef ?? null, STATES[o.state],
      o.landedTotal, o.coveredSubtotal, adj(o, "freight"), adj(o, "tax"), adj(o, "fees"), adj(o, "discount"),
      o.taxTreatment === "included" ? "Yes" : o.taxTreatment === "excluded" ? "No" : "Not known",
      q?.validUntil ?? null, o.leadTime.days, q ? LEAD_TIME_TRIGGERS[o.leadTime.trigger] : null, o.leadTime.source,
      q?.paymentTerms ?? null, [DELIVERY_BASES[i.deliveryBasis], i.deliveryLocation, i.deliveryNotes].filter(Boolean).join(" — "), q?.deliveryTerms ?? null,
      q ? [EVIDENCE[q.evidence.kind], q.evidence.filename, q.evidence.sourceRef].filter(Boolean).join(": ") : null,
      q?.reviewedByName ?? null, o.reasons.join(" "), o.cautions.join(" "),
    ]);
  }

  rows.push([], ["LINES"]);
  rows.push([
    "Requested line", "Item", "Description", "Spec", "Requested qty", "Unit", "Supplier", "Coverage", "Quoted qty", "Quoted unit", "Unit price",
    "Qty in requested unit", "Unit price in requested unit", "Amount", "Conversion", "Substitution", "Source in quote",
  ]);
  input.requested.forEach((r, index) => {
    for (const o of result.offers) {
      if (o.state === "no_quote") continue;
      const c = o.cells[index]!;
      rows.push([
        r.position, r.itemRef, r.description, r.spec, r.quantity, r.unit, offer.get(o.rfqId)!.supplierName, CELLS[c.state],
        c.quotedQuantity, c.quotedUnit, c.unitPrice, c.normalizedQuantity, c.normalizedUnitPrice, c.amount,
        c.conversion ? `1 ${c.quotedUnit} = ${c.conversion.factor} ${r.unit} (${c.conversion.evidence})` : null,
        c.substitution ? [c.state === "covered" ? "Approved" : "", c.substitution.decidedBy, c.substitution.note].filter(Boolean).join(": ") : null,
        c.sourceRef,
      ]);
    }
  });
  const others = result.offers.flatMap((o) => o.otherLines.map((l) => ({ o, l })));
  if (others.length > 0) {
    rows.push([], ["QUOTED LINES LEFT OUT OF TOTALS"], ["Supplier", "Quote line", "Description", "Amount", "Why"]);
    for (const { o, l } of others) rows.push([offer.get(o.rfqId)!.supplierName, l.position, l.description, l.amount, l.why]);
  }
  return "\uFEFF" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Authorized download of a reviewed snapshot. Old snapshots stay downloadable with the values they were reviewed with. */
export async function downloadReviewedSnapshot(
  actor: Actor,
  snapshotId: string,
  /** When given, the snapshot must belong to this project and package. */
  route?: { projectId: string; packageId: string },
): Promise<{ filename: string; text: string }> {
  return withTx(async (tx) => {
    const view = await loadSnapshot(tx, actor, snapshotId);
    if (route && (view.pkg.id !== route.packageId || view.pkg.project.id !== route.projectId)) throw notFound("Comparison");
    const text = renderSnapshotCsv(view);
    await recordAudit(tx, actor, {
      eventType: "comparison.exported",
      entityType: "comparison_snapshot",
      entityId: view.id,
      projectId: view.pkg.project.id,
      packageId: view.pkg.id,
      metadata: { recommendationId: view.recommendation.id, inputSha256: view.inputSha256, sha256: sha256(text) },
    });
    const slug = view.input.packageName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "package";
    return { filename: `comparison-${slug}-${view.asOf.toISOString().slice(0, 10)}-internal.csv`, text };
  });
}
