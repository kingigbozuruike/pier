import Link from "next/link";
import { Badge, Callout } from "@/components/ui";
import type { ComparatorInput } from "@/server/comparison/comparator";
import type { PackagePlan, SourcingPlanResult } from "@/server/comparison/sourcing-plan";
import { ADJUSTMENTS, LEAD_TIME_TRIGGERS } from "@/server/quotes/options";

const NOTICES: Record<SourcingPlanResult["notices"][number], string> = {
  unresolved_scope: "The takeoff contains excluded rows that have not been explicitly resolved. This plan prices only the verified scope.",
  search_bound: "Search limit hit. The plan may not be optimal.",
  coverage_gap: "Not all requested lines have an eligible offer.",
  delivery_commitments_pending: "Ranking is waiting on verified delivery commitments for the need-by date.",
  no_exact_cover: "The eligible offers cannot be combined to cover the package without conflicts.",
  thin_evidence: "Some lines do not have enough competing offers.",
  unresolved_quote: "Some quotes still need clarification before they can be ranked.",
  mixed_cost_basis: "Complete plans use different delivery or tax terms and cannot be ranked against each other.",
  incomparable_schedule: "Delivery dates or lead times are not comparable across plans.",
};
const ISSUES: Record<SourcingPlanResult["offers"][number]["issues"][number], string> = {
  no_reviewed_quote: "No reviewed quote",
  withdrawn: "Supplier withdrew or declined to bid",
  stale_revision: "Quote or RFQ answers an earlier revision",
  currency_mismatch: "Currency does not match the package",
  expired: "Quote expired",
  invalid_dates: "Quote or package dates are invalid",
  unsupported_terms: "Commercial terms or extra lines could not be verified",
  incompatible_delivery: "Delivery terms do not match the package",
  invalid_price: "Price or adjustment is invalid",
  invalid_scope: "Quote scope does not match the request",
  unexplained_line_total: "Quoted line total does not match the calculated amount",
  unexplained_quote_total: "Quoted total does not match the calculated amount",
  unknown_freight: "Freight was not stated",
  unknown_adjustments: "Other adjustments were not stated",
  unknown_tax: "Tax basis was not stated",
  tax_basis_mismatch: "Cannot combine quotes with different tax bases",
  search_limit_hit: "Search limit hit before this offer’s ranking could be completed",
  below_minimum_order: "Order is below the supplier's minimum",
  incomplete_bundle: "Required bundle is incomplete",
  need_by_unverified: "Delivery by the need-by date is not verified",
  after_need_by: "Delivery is after the need-by date",
  partial: "Less than the requested quantity",
  excess: "More than the requested quantity",
  missing: "Line not quoted",
  unclear: "Unclear match",
  alternate_only: "Only quoted as an alternate",
  substitution_pending: "Substitution not yet approved",
  substitution_rejected: "Substitution rejected",
  invalid_conversion: "No valid, evidenced unit conversion",
  split: "Quantity is split across quote lines",
};
const DECISIONS: Record<Exclude<SourcingPlanResult["offers"][number]["decision"], "selected">, string> = {
  equal_cost_alternative: "Another complete plan ties on cost",
  higher_plan_cost: "Higher complete-plan cost",
  no_feasible_combination: "Does not fit into a feasible complete plan",
  not_ranked: "Not ranked",
};
const CHARGES = { freight: "Freight", tax: "Tax", fees: "Other fees", discount: "Discount" } as const;

function scheduleText(schedule: PackagePlan["schedule"]): string {
  if (!schedule) return "Schedule not comparable";
  if (schedule.kind === "date") return `Latest delivery: ${schedule.value}`;
  return `Longest lead time: ${schedule.value} ${schedule.value === 1 ? "day" : "days"} ${LEAD_TIME_TRIGGERS[schedule.trigger].toLowerCase()}`;
}

export function SourcingPlanPanel({ plan, input, packageHref }: { plan: SourcingPlanResult; input: ComparatorInput; packageHref: string }) {
  const { best, fasterAlternative, search } = plan;
  const definitive = plan.status === "recommended";
  const excluded = plan.offers.filter((offer) => offer.decision !== "selected");
  const requested = new Map(input.requested.map((line) => [line.id, line]));
  const gaps = plan.coverage.filter((line) => !line.eligibleRfqIds.length && !line.pendingDeliveryRfqIds?.length);
  const pendingDelivery = plan.coverage.filter((line) => !line.eligibleRfqIds.length && line.pendingDeliveryRfqIds?.length);
  const money = (value: string) => `${value} ${plan.currency ?? ""}`.trim();
  return (
    <section aria-labelledby="package-sourcing-plan" className="space-y-3 px-5 pt-4 text-sm text-slate-700">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="package-sourcing-plan" className="font-semibold text-ink">Package sourcing plan</h3>
        <Badge tone={definitive ? "success" : "warning"}>
          {search.boundHit ? "Search limit reached" : definitive ? "Definitive recommendation" : "Not comparable — no definitive winner"}
        </Badge>
      </div>
      {plan.notices.length > 0 ? (
        <Callout tone="warning">
          <ul className="list-disc space-y-1 pl-4">{plan.notices.map((notice) => <li key={notice}>{NOTICES[notice]}</li>)}</ul>
        </Callout>
      ) : null}
      {best ? (
        <>
          <p><strong className="text-ink">{definitive ? "Landed cost" : "Best known landed cost"}: {money(best.landedTotal)}</strong> · {best.supplierCount} {best.supplierCount === 1 ? "supplier" : "suppliers"} · {scheduleText(best.schedule)}</p>
          <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
            {best.offers.map((offer) => {
              const source = input.offers.find(({ rfqId }) => rfqId === offer.rfqId)?.quote;
              const charges = ADJUSTMENTS.flatMap((key) => {
                const adjustment = offer.adjustments[key];
                return adjustment.counted && adjustment.amount !== null
                  ? [`${CHARGES[key]}: ${key === "discount" ? "−" : ""}${money(adjustment.amount)}`] : [];
              });
              return (
                <li key={offer.rfqId} className="space-y-1 px-3 py-2">
                  <h4 className="font-semibold text-ink">{offer.supplierName}</h4>
                  <p>
                    <Link href={`${packageHref}/rfqs/${offer.rfqId}/quotes/${offer.quoteRevisionId}`} className="text-pier-700 underline">
                      {source ? `Quote revision ${source.revisionNo}` : "Quote evidence"}
                    </Link>
                    {offer.evidence.filename || offer.evidence.sourceRef ? ` · ${[offer.evidence.filename, offer.evidence.sourceRef].filter(Boolean).join(" · ")}` : null}
                  </p>
                  <p>{charges.length ? `Fixed adjustments counted once: ${charges.join("; ")}` : "No fixed adjustments counted."}</p>
                  <ul className="list-disc pl-4">
                    {offer.assignments.map(({ requested: line, quoteLine }) => (
                      <li key={line.id}>
                        Line {line.position}: {line.description} — {line.quantity} {line.unit}
                        {quoteLine.sourceRef ? ` · Source: ${quoteLine.sourceRef}` : null}
                        {quoteLine.conversion ? ` · Conversion: ${quoteLine.conversion.evidence}` : null}
                        {quoteLine.substitution?.decidedBy ? ` · Substitution approved by ${quoteLine.substitution.decidedBy}` : null}
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        </>
      ) : <p>No complete package plan can be recommended.</p>}
      {fasterAlternative ? (
        <p><strong className="text-ink">Faster alternative:</strong> {[...new Set(fasterAlternative.plan.offers.map((offer) => offer.supplierName))].join(", ")} · {scheduleText(fasterAlternative.plan.schedule)} · {money(fasterAlternative.plan.landedTotal)} ({money(fasterAlternative.costPremium)} more).</p>
      ) : null}
      {[{ title: "Uncovered lines", lines: gaps }, { title: "Awaiting delivery commitments", lines: pendingDelivery }].map(({ title, lines }) => lines.length > 0 ? (
        <div key={title}>
          <h4 className="font-semibold text-ink">{title}</h4>
          <ul className="list-disc pl-4">
            {lines.map(({ requestedId }) => {
              const line = requested.get(requestedId);
              return <li key={requestedId}>{line ? `Line ${line.position}: ${line.description} — ${line.quantity} ${line.unit}` : requestedId}</li>;
            })}
          </ul>
        </div>
      ) : null)}
      {excluded.length > 0 ? (
        <div>
          <h4 className="font-semibold text-ink">Other offers</h4>
          <ul className="list-disc pl-4">
            {excluded.map(({ rfqId, decision, issues, gaps: offerGaps, lowestCompletePlanTotal }) => (
              <li key={rfqId}>
                <strong>{input.offers.find((offer) => offer.rfqId === rfqId)?.supplierName ?? rfqId}:</strong>{" "}
                {decision !== "selected" ? DECISIONS[decision] : null}
                {lowestCompletePlanTotal !== null ? ` (${money(lowestCompletePlanTotal)})` : null}
                {issues.length ? ` — ${issues.map((issue) => ISSUES[issue]).join("; ")}` : null}
                {offerGaps.length ? ` (${offerGaps.map(({ requestedId }) => `line ${requested.get(requestedId)?.position ?? requestedId}`).join(", ")})` : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
