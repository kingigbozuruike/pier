import { recordAudit } from "../audit";
import { compare, type ComparatorInput, type ComparisonResult } from "../comparison/comparator";
import { buildComparison } from "../comparison/service";
import type { SourcingPlanResult } from "../comparison/sourcing-plan";
import type { JobDefinition } from "../workflow/jobs";
import { canonicalHash } from "./canonical";
import { evaluateLotEvidence, type LotEvidence, type LotScope } from "./evidence";
import { markOverdueRfqs } from "./ingestion";
import { recordRunEvent } from "./service";

type Trigger = "sufficient_evidence" | "response_deadline" | "late_quote";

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
      if (!outbound.length) return;

      const built = await buildComparison(tx, orgId, { id: run.package_id, name: run.package_name, project: { name: run.project_name } }, {
        scope: { packageRevisionId: run.package_revision_id, rfqRevisionIds: outbound.map((o) => o.rfq_revision_id) },
        now,
      });
      if (!built) throw new Error("The sourcing run's reviewed scope is unavailable");
      const { rows: [latest] } = await tx.query<{ version_no: number; input: ComparatorInput }>(
        `select version_no, input from sourcing_run_recommendations
          where org_id = $1 and run_id = $2 order by version_no desc limit 1`, [orgId, runId],
      );
      if (latest) {
        const previousQuotes = new Map(latest.input.offers.map((o) => [o.rfqId, o.quote?.id]));
        if (!built.input.offers.some((o) => o.quote?.id && o.quote.id !== previousQuotes.get(o.rfqId))) return;
      }
      // A date-only response window closes at the end of its UTC day.
      const deadline = run.status === "awaiting_quotes" && run.response_due !== null && run.response_due < built.input.asOfDate;
      if (!latest && !deadline && !built.pins.some((pin) => pin.quoteRevisionId)) return;

      const { rows: lots } = await tx.query<LotScope>(
        `select l.id as "lotId", coalesce(array_agg(i.takeoff_line_id order by i.takeoff_line_id)
                    filter (where i.takeoff_line_id is not null), '{}') as "lineIds"
           from sourcing_lots l
           left join sourcing_lot_lines i on i.org_id = l.org_id and i.run_id = l.run_id and i.lot_id = l.id
          where l.org_id = $1 and l.run_id = $2 group by l.id order by l.lot_no`, [orgId, runId],
      );
      const minimum = run.min_comparable_offers_per_lot;
      // This job runs in the standalone workflow worker, not the web request process.
      const result = compare(built.input);
      const plan = result.sourcingPlan!;
      const { sufficient, lotEvidence } = evaluateLotEvidence(lots, built.input.offers, plan.coverage, minimum);
      if (!latest && !deadline && !sufficient) return;
      const trigger: Trigger = latest ? "late_quote" : deadline ? "response_deadline" : "sufficient_evidence";
      if (deadline) await markOverdueRfqs(tx, orgId, runId, now);

      const versionNo = (latest?.version_no ?? 0) + 1;
      const factsVersion = canonicalHash({ comparison: built.factsVersion, lots, minimum });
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
