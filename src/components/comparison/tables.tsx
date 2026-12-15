import Link from "next/link";
import { Fragment } from "react";
import { SourcingPlanPanel } from "@/components/comparison/sourcing-plan";
import { Badge, Callout, type Tone } from "@/components/ui";
import type { CellState, ComparatorInput, ComparisonResult, OfferResult } from "@/server/comparison/comparator";
import { COMPARISON_LABELS } from "@/server/comparison/service";
import { DELIVERY_BASES } from "@/server/packages/options";
import { ADJUSTMENTS, LEAD_TIME_TRIGGERS } from "@/server/quotes/options";

const { STATES, CELLS, REPLIES, EVIDENCE } = COMPARISON_LABELS;
const STATE_TONES: Record<OfferResult["state"], Tone> = { comparable: "success", not_comparable: "warning", no_quote: "neutral" };
const ADJUSTMENT_LABELS = { freight: "Freight", tax: "Tax", fees: "Other fees", discount: "Discount" } as const;
const SUMMARY_TITLES: Record<ComparisonResult["summary"]["kind"], string> = {
  none_comparable: "Nothing to rank yet",
  single_comparable: "One comparable offer — not a competitive result",
  mixed_tax_basis: "Totals are not on the same tax basis",
  mixed_delivery_basis: "Offers were not asked for the same delivery",
  tie: "Tied on landed total",
  tradeoff: "Cost and lead time point to different suppliers",
  lowest_cost: "Lowest landed total among comparable offers",
};

function cellTone(state: CellState): string {
  if (state === "covered") return "";
  return state === "not_asked" || state === "missing" ? "bg-slate-50" : "bg-amber-50";
}

/** Read-only view of one comparison: summary, one column per supplier, and line coverage. */
export function ComparisonTables({ packageHref, input, result }: { packageHref: string; input: ComparatorInput; result: ComparisonResult }) {
  const offers = result.offers.map((o) => ({ o, i: input.offers.find((x) => x.rfqId === o.rfqId)! }));
  const quoted = offers.filter(({ o }) => o.state !== "no_quote");
  const s = result.summary;
  const plan = result.sourcingPlan;
  const th = "px-4 py-2 text-left align-top font-medium text-slate-600";
  const td = "px-4 py-2 align-top";
  return (
    <div className="space-y-5">
      {plan ? (
        <>
          <SourcingPlanPanel plan={plan} input={input} packageHref={packageHref} />
          <div className="border-t border-slate-200 px-5 pt-4 text-sm">
            <h3 className="font-semibold text-ink">Per-supplier quote details</h3>
            <p className="text-slate-600">Each column shows one quote, not a package-plan ranking.</p>
          </div>
        </>
      ) : <div className="px-5 pt-4">
        <Callout tone={s.kind === "lowest_cost" || s.kind === "tie" || s.kind === "tradeoff" ? "info" : "warning"} title={SUMMARY_TITLES[s.kind]}>
          <ul className="space-y-1">
            {s.statements.map((line) => (
              <li key={line}>{line}</li>
            ))}
            <li>{s.schedule}</li>
          </ul>
        </Callout>
      </div>}

      {offers.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-slate-600">No RFQ has been marked sent for this package yet.</p>
      ) : (
        <div className="overflow-x-auto border-t border-slate-200">
          <table className="w-full min-w-[44rem] text-sm">
            <caption className="sr-only">Suppliers side by side</caption>
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50">
                <th scope="col" className={`${th} w-44`}>
                  <span className="sr-only">Measure</span>
                </th>
                {offers.map(({ o, i }) => (
                  <th key={o.rfqId} scope="col" className={th}>
                    <span className="block font-semibold text-ink">{i.supplierName}</span>
                    <Link href={`${packageHref}/rfqs/${i.rfqId}?rev=${i.rfqRevisionNo}`} className="font-mono text-xs font-normal text-pier-700 underline">
                      {i.rfqReference}
                    </Link>
                    <span className="text-xs font-normal text-slate-500"> · rev {i.rfqRevisionNo}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              <tr>
                <th scope="row" className={th}>Status</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={td}>
                    <span className="flex flex-wrap gap-1">
                      <Badge tone={STATE_TONES[o.state]}>{STATES[o.state]}</Badge>
                      {!plan && s.lowestCostRfqIds.includes(o.rfqId) ? <Badge tone="info">Lowest landed total</Badge> : null}
                      {!plan && s.fastestRfqIds.includes(o.rfqId) && s.fastestRfqIds.length < s.comparableRfqIds.length ? <Badge tone="info">Shortest lead time</Badge> : null}
                    </span>
                    {o.reasons.length > 0 ? (
                      <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-800">
                        {o.reasons.map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    ) : null}
                    {o.cautions.length > 0 ? (
                      <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-slate-600">
                        {o.cautions.map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={th}>Landed total</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={`${td} num`}>
                    {o.landedTotal ? (
                      <>
                        <span className="text-base font-semibold text-ink">{o.landedTotal}</span> {input.currency}
                        <span className="block text-xs text-slate-500">{o.taxTreatment === "included" ? "includes tax" : "no tax applies"}</span>
                      </>
                    ) : (
                      <span className="text-slate-500">{o.state === "no_quote" ? "—" : "Not comparable"}</span>
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={th}>Covered lines</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={`${td} num`}>
                    {o.coveredSubtotal === null ? "—" : `${o.coveredSubtotal} (${o.cells.filter((c) => c.state === "covered").length} of ${input.requested.length})`}
                  </td>
                ))}
              </tr>
              {ADJUSTMENTS.map((key) => (
                <tr key={key}>
                  <th scope="row" className={th}>{ADJUSTMENT_LABELS[key]}</th>
                  {offers.map(({ o }) => {
                    const a = o.adjustments[key];
                    return (
                      <td key={o.rfqId} className={`${td} num`}>
                        {o.state === "no_quote" ? (
                          "—"
                        ) : a.status === "known" ? (
                          `${key === "discount" ? "−" : ""}${a.amount}${a.counted ? "" : " (already in prices)"}`
                        ) : a.status === "unknown" ? (
                          <span className="font-medium text-amber-800">Not stated</span>
                        ) : (
                          <span className="text-slate-500">Does not apply</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr>
                <th scope="row" className={th}>Lead time</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={td}>
                    {o.state === "no_quote" ? (
                      "—"
                    ) : o.leadTime.days === null ? (
                      <span className="font-medium text-amber-800">Not stated</span>
                    ) : (
                      <>
                        {o.leadTime.days} days{" "}
                        <span className={o.leadTime.trigger === "unknown" ? "font-medium text-amber-800" : "text-slate-600"}>
                          {o.leadTime.trigger === "unknown" ? "(starting point not stated)" : LEAD_TIME_TRIGGERS[o.leadTime.trigger].toLowerCase()}
                        </span>
                        {o.leadTime.source ? <span className="block text-xs text-slate-500">Source: {o.leadTime.source}</span> : null}
                      </>
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={th}>Valid until</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={td}>{i.quote ? (i.quote.validUntil ?? "Not stated") : "—"}</td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={th}>Terms</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={`${td} text-slate-700`}>
                    {i.quote ? (
                      <>
                        <span className="block">Payment: {i.quote.paymentTerms ?? "not stated"}</span>
                        <span className="block">Asked for: {[DELIVERY_BASES[i.deliveryBasis], i.deliveryLocation, i.deliveryNotes].filter(Boolean).join(" — ")}</span>
                        <span className="block">Delivery: {i.quote.deliveryTerms ?? "not stated"}</span>
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={th}>Evidence</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={td}>
                    {i.quote ? (
                      <>
                        <Link href={`${packageHref}/rfqs/${i.rfqId}/quotes/${i.quote.id}`} className="font-medium text-pier-700 underline">
                          Quote revision {i.quote.revisionNo}
                        </Link>
                        <span className="block text-xs text-slate-500">
                          {[EVIDENCE[i.quote.evidence.kind], i.quote.evidence.filename, i.quote.evidence.sourceRef].filter(Boolean).join(" · ")}
                        </span>
                        <span className="block text-xs text-slate-500">Reviewed by {i.quote.reviewedByName}</span>
                      </>
                    ) : (
                      <span className="text-slate-600">{i.replyIngestionPending ? "Reply received — processing retry pending" : REPLIES[i.replyStatus]}</span>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {quoted.length > 0 ? (
        <div className="overflow-x-auto border-t border-slate-200">
          <table className="w-full min-w-[44rem] text-sm">
            <caption className="px-5 py-3 text-left text-sm font-semibold text-ink">Line coverage</caption>
            <thead>
              <tr className="border-y border-slate-200 bg-slate-50">
                <th scope="col" className={th}>Requested (scope rev {input.scopeRevisionNo})</th>
                {quoted.map(({ o, i }) => (
                  <th key={o.rfqId} scope="col" className={th}>{i.supplierName}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {input.requested.map((r, index) => (
                <tr key={r.id}>
                  <th scope="row" className={`${td} text-left font-normal`}>
                    <span className="font-medium text-ink">
                      {r.position}. {r.description}
                    </span>
                    <span className="block text-xs text-slate-500">
                      {[r.itemRef, r.spec].filter(Boolean).join(" · ")}
                      {r.itemRef || r.spec ? " · " : ""}
                      <span className="num">{r.quantity}</span> {r.unit}
                    </span>
                  </th>
                  {quoted.map(({ o }) => {
                    const c = o.cells[index]!;
                    return (
                      <td key={o.rfqId} className={`${td} ${cellTone(c.state)}`}>
                        {c.amount !== null ? (
                          <span className="num block">
                            <span className={c.state === "covered" ? "font-medium text-ink" : "text-slate-500 line-through"}>{c.amount}</span>
                            <span className="text-xs text-slate-500">
                              {" "}
                              {c.quotedQuantity} {c.quotedUnit} × {c.unitPrice}
                            </span>
                          </span>
                        ) : null}
                        {c.state !== "covered" ? <span className="block font-medium text-amber-900">{CELLS[c.state]}</span> : null}
                        {c.conversion ? (
                          <span className="block text-xs text-slate-600">
                            1 {c.quotedUnit} = {c.conversion.factor} {r.unit}, so {c.normalizedQuantity} {r.unit} at {c.normalizedUnitPrice}. Evidence: {c.conversion.evidence}
                          </span>
                        ) : null}
                        {c.substitution ? (
                          <span className="block text-xs text-slate-600">
                            Substitution{c.state === "covered" ? " approved" : ""}
                            {c.substitution.decidedBy ? ` by ${c.substitution.decidedBy}` : ""}
                            {c.substitution.note ? `: ${c.substitution.note}` : ""}
                          </span>
                        ) : null}
                        {c.sourceRef ? <span className="block text-xs text-slate-500">Source: {c.sourceRef}</span> : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {quoted.some(({ o }) => o.otherLines.length > 0) ? (
        <div className="border-t border-slate-200 px-5 py-4 text-sm">
          <h3 className="font-semibold text-ink">Quoted lines left out of totals</h3>
          <dl className="mt-2 space-y-2">
            {quoted
              .filter(({ o }) => o.otherLines.length > 0)
              .map(({ o, i }) => (
                <Fragment key={o.rfqId}>
                  <dt className="font-medium text-slate-800">{i.supplierName}</dt>
                  {o.otherLines.map((l) => (
                    <dd key={l.position} className="text-slate-700">
                      Line {l.position}: {l.description} — <span className="num">{l.amount}</span> ({l.why.toLowerCase()})
                    </dd>
                  ))}
                </Fragment>
              ))}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
