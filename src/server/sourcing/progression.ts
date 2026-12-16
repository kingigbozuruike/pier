import { recordAudit } from "../audit";
import { compare, type ComparatorInput, type ComparisonResult } from "../comparison/comparator";
import { buildComparison } from "../comparison/service";
import { DEFAULT_PLAN_POLICY, type SourcingPlanResult } from "../comparison/sourcing-plan";
import { costBasisKey, deliveryKey } from "../quotes/validation";
import type { JobDefinition } from "../workflow/jobs";
import { canonicalHash } from "./canonical";
import { evaluateLotEvidence, type LotEvidence, type LotScope } from "./evidence";
import { markOverdueRfqs } from "./ingestion";
import { canCloseUnresolvedScope } from "./request-progress";
import { recordRunEvent } from "./service";

type Trigger = "sufficient_evidence" | "response_deadline" | "late_quote" | "supplier_withdrawal" | "offer_expired" | "scope_replies_complete";
const isWithdrawal = (status: ComparatorInput["offers"][number]["replyStatus"]) => status === "no_bid" || status === "declined";

export interface RunRecommendation {
  id: string;
  versionNo: number;
  triggerKind: Trigger;
  factsVersion: string;
  inputSha256: string;
  planStatus: SourcingPlanResult["status"];
  minComparableOffersPerLot: number;
  lotEvidence: LotEvidence[];
  result: ComparisonResult;
  createdAt: Date;
}

export function createEvaluateSourcingRunJob(clock: () => Date = () => new Date()): JobDefinition {
  return {
    async run(tx, job) {
      const { orgId, runId, jobId } = job;
      const { rows: [run] } = await tx.query<{
        status: "awaiting_quotes" | "recommendation_ready"; package_id: string; package_revision_id: string; project_id: string;
        package_name: string; project_name: string; response_due: string | null; min_comparable_offers_per_lot: number;
      }>(
        `select r.status, r.package_id, r.package_revision_id, r.project_id, r.response_due, r.min_comparable_offers_per_lot,
                p.name as package_name, j.name as project_name
           from sourcing_runs r
           join packages p on p.org_id = r.org_id and p.id = r.package_id
           join projects j on j.org_id = r.org_id and j.id = r.project_id
          where r.org_id = $1 and r.id = $2 and r.status in ('awaiting_quotes', 'recommendation_ready')
          for update of r`,
        [orgId, runId],
      );
      if (!run) return;
      const now = clock();
      const { rows: outbound } = await tx.query<{ rfq_revision_id: string }>(
        `select rfq_revision_id from outbound_messages
          where org_id = $1 and run_id = $2 and provider = 'synthetic' and accepted_at is not null`,
        [orgId, runId],
      );
      const scopeRepliesComplete = run.status === "awaiting_quotes" && await canCloseUnresolvedScope(tx, orgId, runId);
      if (!outbound.length && !scopeRepliesComplete) return;

      // A date-only response window closes at the end of its UTC day.
      const deadlinePassed = run.response_due !== null && run.response_due < now.toISOString().slice(0, 10);
      if (deadlinePassed) await markOverdueRfqs(tx, orgId, runId, now);
      const deadline = run.status === "awaiting_quotes" && deadlinePassed;

      const minimum = run.min_comparable_offers_per_lot;
      const built = await buildComparison(tx, orgId, { id: run.package_id, name: run.package_name, project: { name: run.project_name } }, {
        scope: { runId, packageRevisionId: run.package_revision_id, rfqRevisionIds: outbound.map((o) => o.rfq_revision_id) },
        now,
        sourcingPlanPolicy: { ...DEFAULT_PLAN_POLICY, minOffersPerLine: minimum },
      });
      if (!built) throw new Error("The sourcing run's reviewed scope is unavailable");
      const asOf = built.input.asOfDate;
      const expired = built.input.offers
        .filter((o) => !isWithdrawal(o.replyStatus) && o.quote?.validUntil && o.quote.validUntil < asOf)
        .map((o) => o.rfqId).sort();
      const { rows: [latest] } = await tx.query<{ version_no: number; input: ComparatorInput }>(
        `select version_no, input from sourcing_run_recommendations
          where org_id = $1 and run_id = $2 order by version_no desc limit 1`, [orgId, runId],
      );
      let revisionTrigger: Trigger | null = null;
      if (latest) {
        const previousOffers = new Map(latest.input.offers.map((o) => [o.rfqId, o]));
        const withdrawn = built.input.offers.some((offer) => {
          const previous = previousOffers.get(offer.rfqId);
          return previous?.quote && !isWithdrawal(previous.replyStatus) && isWithdrawal(offer.replyStatus);
        });
        const newQuote = built.input.offers.some((o) => o.quote && o.quote.id !== previousOffers.get(o.rfqId)?.quote?.id);
        const newlyExpired = built.input.offers.some((o) => {
          const validUntil = previousOffers.get(o.rfqId)?.quote?.validUntil;
          return expired.includes(o.rfqId) && validUntil === o.quote?.validUntil && validUntil! >= latest.input.asOfDate;
        });
        if (!withdrawn && !newQuote && !newlyExpired) return;
        revisionTrigger = withdrawn ? "supplier_withdrawal" : newQuote ? "late_quote" : "offer_expired";
      }
      if (!latest && !deadline && !scopeRepliesComplete && !built.pins.some((pin) => pin.quoteRevisionId)) return;

      const { rows: lots } = await tx.query<LotScope>(
        `select l.id as "lotId", coalesce(array_agg(i.takeoff_line_id order by i.takeoff_line_id)
                    filter (where i.takeoff_line_id is not null), '{}') as "lineIds"
           from sourcing_lots l
           left join sourcing_lot_lines i on i.org_id = l.org_id and i.run_id = l.run_id and i.lot_id = l.id
          where l.org_id = $1 and l.run_id = $2 group by l.id order by l.lot_no`, [orgId, runId],
      );
      // This job runs in the standalone workflow worker, not the web request process.
      const result = compare(built.input);
      const plan = result.sourcingPlan!;
      const rankable = plan.best !== null && !plan.search.boundHit;
      const rankedRfqs = new Set(plan.offers.filter((offer) => offer.lowestCompletePlanTotal !== null).map((offer) => offer.rfqId));
      const taxByRfq = new Map(result.offers.map((offer) => [offer.rfqId, offer.taxTreatment]));
      const evidenceOffers = built.input.offers
        .filter((offer) => !rankable || rankedRfqs.has(offer.rfqId))
        .map((offer) => ({ ...offer, costBasis: costBasisKey(deliveryKey(offer), taxByRfq.get(offer.rfqId)!) }));
      const { sufficient, lotEvidence } = evaluateLotEvidence(lots, evidenceOffers, plan.coverage, minimum);
      if (!latest && !deadline && !scopeRepliesComplete && (!rankable || !sufficient)) return;
      if (!sufficient && plan.best && !plan.notices.includes("thin_evidence")) {
        plan.notices.push("thin_evidence");
        plan.status = "provisional";
      }
      const trigger: Trigger = revisionTrigger ?? (deadline && outbound.length ? "response_deadline"
        : scopeRepliesComplete && (!rankable || !sufficient) ? "scope_replies_complete" : "sufficient_evidence");
      if (trigger === "scope_replies_complete") plan.status = "provisional";
      const versionNo = (latest?.version_no ?? 0) + 1;
      const factsVersion = canonicalHash({ comparison: built.factsVersion, lots, minimum, ...(expired.length && { expired }) });
      const { rows: [recommendation] } = await tx.query<{ id: string }>(
        `insert into sourcing_run_recommendations
           (org_id,run_id,version_no,trigger_kind,facts_version,input_sha256,plan_status,min_comparable_offers_per_lot,lot_evidence,input,result)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (org_id,run_id,facts_version) do nothing returning id`,
        [orgId, runId, versionNo, trigger, factsVersion, canonicalHash(built.input), plan.status,
          minimum, JSON.stringify(lotEvidence), built.input, result],
      );
      if (!recommendation) return;
      await tx.query(`update sourcing_runs set status = 'recommendation_ready', updated_at = now() where org_id = $1 and id = $2`, [orgId, runId]);
      await recordRunEvent(tx, orgId, runId, run.status, "recommendation_ready", { jobId }, "sourcing.recommendation_issued");
      await recordAudit(tx, { orgId, userId: null }, {
        eventType: "sourcing.recommendation_issued", entityType: "sourcing_run_recommendation", entityId: recommendation.id,
        projectId: run.project_id, packageId: run.package_id, metadata: { runId, versionNo, trigger },
      });
    },
  };
}
