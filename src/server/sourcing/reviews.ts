import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import type { ComparatorInput } from "../comparison/comparator";
import { buildComparison } from "../comparison/service";
import type { PackagePlan } from "../comparison/sourcing-plan";
import { compareInWorker, ComparisonUnavailable, decodeComparison } from "../comparison/worker";
import { isUuid, withTx } from "../db/pool";
import { conflict, invalid, notFound, stale } from "../errors";
import { canonicalHash } from "./canonical";

export type ReviewKind = "package_override" | "revision_request";
export interface RunReview {
  id: string; recommendation_id: string; review_no: number; kind: ReviewKind; reason: string;
  selected_rfq_ids: string[]; input: ComparatorInput | null; plan: PackagePlan | null;
  display_name: string; occurred_at: Date;
}
const schema = z.object({
  kind: z.enum(["package_override", "revision_request"]), recommendationId: z.uuid(), requestId: z.uuid(),
  expectedOverrideVersion: z.coerce.number().int().nonnegative(),
  reason: z.string().trim().min(1, "Explain the change or request").max(2000),
  rfqIds: z.array(z.uuid()).max(64), activeMs: z.string(),
});
const facts = (input: ComparatorInput) => canonicalHash({ ...input, asOfDate: "", evaluatedAt: "",
  // Reply-only changes cannot withdraw an offer that never had a quote. Keep
  // quote revisions and quoted-offer withdrawals in this stale-evidence check.
  offers: input.offers.map((offer) => ({ ...offer, replyStatus: offer.quote ? offer.replyStatus : "awaiting" })),
});

/** Records an internal choice or request only: no workflow, approval, RFQ or outbox writes. */
export async function recordRunReview(actor: Actor, runId: string, raw: z.input<typeof schema>) {
  if (!isUuid(runId)) throw notFound("Sourcing run");
  return withTx(async (tx) => {
    const { rows: [scope] } = await tx.query<{ project_id: string; package_id: string; package_revision_id: string; name: string }>(
      `select r.project_id, r.package_id, r.package_revision_id, p.name from sourcing_runs r
       join packages p on p.org_id = r.org_id and p.id = r.package_id where r.org_id = $1 and r.id = $2`, [actor.orgId, runId]);
    if (!scope) throw notFound("Sourcing run");
    const project = await requireProject(tx, actor, scope.project_id);
    // Shared with ingestion, quote acceptance and autonomous recommendation issuance.
    const { rows: [run] } = await tx.query<{ status: string }>(
      "select status from sourcing_runs where org_id = $1 and id = $2 for no key update", [actor.orgId, runId]);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw invalid("Check the request", Object.fromEntries(parsed.error.issues.map((e) => [String(e.path[0]), e.message])));
    const data = parsed.data;
    const rfqIds = [...new Set(data.rfqIds)].sort();
    if (rfqIds.length !== data.rfqIds.length) throw invalid("Choose each offer once");
    const hash = canonicalHash({ kind: data.kind, recommendationId: data.recommendationId, reason: data.reason, rfqIds });
    const { rows: [replay] } = await tx.query<{ id: string; request_sha256: string; actor_user_id: string }>(
      "select id, request_sha256, actor_user_id from sourcing_run_reviews where org_id = $1 and run_id = $2 and request_id = $3",
      [actor.orgId, runId, data.requestId]);
    if (replay) {
      if (replay.request_sha256 !== hash || replay.actor_user_id !== actor.userId) throw conflict("This request was already used. Reload and try again.");
      return replay.id;
    }
    if (!run || run.status !== "recommendation_ready") throw conflict("This run is not ready for a recommendation review");
    const { rows: [recommendation] } = await tx.query<{ id: string; input: ComparatorInput }>(
      "select id, input from sourcing_run_recommendations where org_id = $1 and run_id = $2 order by version_no desc limit 1", [actor.orgId, runId]);
    if (!recommendation || recommendation.id !== data.recommendationId) throw stale("The recommendation");
    const { rows: [versions] } = await tx.query<{ latest: number; override: number }>(
      `select coalesce(max(review_no), 0)::int as latest,
        coalesce(max(review_no) filter (where kind = 'package_override' and recommendation_id = $3), 0)::int as override
       from sourcing_run_reviews where org_id = $1 and run_id = $2`, [actor.orgId, runId, recommendation.id]);
    if (!versions) throw new Error("Missing review counter");
    let input: ComparatorInput | null = null;
    let plan: PackagePlan | null = null;
    if (data.kind === "package_override") {
      if (data.expectedOverrideVersion !== versions.override) throw stale("The contractor package choice");
      if (!rfqIds.length || rfqIds.some((id) => !recommendation.input.offers.some((o) => o.rfqId === id))) throw invalid("Choose existing offers for the complete package", { rfqIds: "Select the complete set of offers" });
      const { rows: outbound } = await tx.query<{ rfq_revision_id: string }>(
        "select rfq_revision_id from outbound_messages where org_id = $1 and run_id = $2 and provider = 'synthetic' and accepted_at is not null", [actor.orgId, runId]);
      const current = await buildComparison(tx, actor.orgId, { id: scope.package_id, name: scope.name, project }, {
        scope: { runId, packageRevisionId: scope.package_revision_id, rfqRevisionIds: outbound.map((o) => o.rfq_revision_id) },
        sourcingPlanPolicy: recommendation.input.sourcingPlanPolicy,
      });
      if (!current || facts(current.input) !== facts(recommendation.input)) throw stale("The quote evidence");
      // Revalidate against today's expiry and need-by constraints, not the old evaluation date.
      // A buyer selects offers, not a competitive ranking; one chosen offer per line is expected.
      input = { ...current.input, offers: current.input.offers.filter((o) => rfqIds.includes(o.rfqId)),
        sourcingPlanPolicy: { ...current.input.sourcingPlanPolicy!, minOffersPerLine: 1 } };
      let comparison;
      try { comparison = await decodeComparison(await compareInWorker(actor.orgId, input)); }
      catch (error) { if (error instanceof ComparisonUnavailable) throw conflict(error.message); throw error; }
      const solved = comparison.sourcingPlan!;
      plan = solved.best;
      if (!plan || solved.search.boundHit || solved.status !== "recommended" ||
        canonicalHash(plan.offers.map((o) => o.rfqId).sort()) !== canonicalHash(rfqIds)) {
        throw invalid("These offers do not form a validated complete package plan. Keep eligibility, quantities, terms and the need-by date unchanged.", { rfqIds: "Choose one compatible complete set; no partial or overlapping offers" });
      }
    } else if (rfqIds.length) throw invalid("A revised-run request records a reason, not supplier selections");
    const activeMs = /^\d+$/.test(data.activeMs) && Number(data.activeMs) <= 86_400_000 ? Number(data.activeMs) : null;
    const { rows: [review] } = await tx.query<{ id: string }>(
      `insert into sourcing_run_reviews (org_id, run_id, recommendation_id, review_no, kind, actor_user_id, reason,
        request_id, request_sha256, selected_rfq_ids, input, plan, active_ms)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`,
      [actor.orgId, runId, recommendation.id, versions.latest + 1, data.kind, actor.userId, data.reason, data.requestId, hash, rfqIds, input, plan, activeMs]);
    if (!review) throw new Error("Review was not recorded");
    await recordAudit(tx, actor, { eventType: `sourcing.${data.kind}`, entityType: "sourcing_run_review", entityId: review.id,
      projectId: project.id, packageId: scope.package_id, metadata: { runId, recommendationId: recommendation.id, reviewNo: versions.latest + 1 } });
    return review.id;
  });
}
