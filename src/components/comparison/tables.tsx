import { ArrowLeftRight } from "lucide-react";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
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
  return state === "not_asked" || state === "missing" ? "bg-canvas" : "bg-warning-fill";
}

function ComparisonTable({ title, columns, children }: { title: string; columns: number; children: ReactNode }) {
  return (
    <section className="@container min-w-0 rounded-lg border border-divider">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-divider px-3 py-2.5">
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {columns > 1 ? (
          <span className={`flex items-center gap-1.5 text-xs text-muted ${columns === 2 ? "@min-[31rem]:hidden" : columns === 3 ? "@min-[42rem]:hidden" : ""}`}>
            <ArrowLeftRight aria-hidden="true" className="size-3.5" /> Scroll to see more
          </span>
        ) : null}
      </div>
      <div role="region" aria-label={title} tabIndex={0} className="overflow-x-auto rounded-b-lg focus-visible:-outline-offset-2">
        <table className="w-full text-row">
          <caption className="sr-only">{title}</caption>
          {children}
        </table>
      </div>
    </section>
  );
}

/** Read-only view of one comparison: summary, one column per supplier, and line coverage. */
export function ComparisonTables({ packageHref, input, result }: { packageHref: string; input: ComparatorInput; result: ComparisonResult }) {
  const offers = result.offers.map((o) => ({ o, i: input.offers.find((x) => x.rfqId === o.rfqId)! }));
  const quoted = offers.filter(({ o }) => o.state !== "no_quote");
  const s = result.summary;
  const th = "px-3 py-2.5 text-left align-top font-semibold text-muted";
  const td = "px-3 py-2.5 align-top wrap-anywhere";
  const pinned = "sticky left-0 min-w-28 border-r border-divider sm:min-w-36";
  const rowHeading = `${th} ${pinned} bg-panel`;
  const supplierHeading = `${th} min-w-44 wrap-anywhere`;
  return (
    <div className="min-w-0 space-y-4 px-4 py-4">
      <div className="wrap-anywhere">
        <Callout tone={s.kind === "lowest_cost" || s.kind === "tie" || s.kind === "tradeoff" ? "info" : "warning"} title={SUMMARY_TITLES[s.kind]}>
          <ul className="space-y-1">
            {s.statements.map((line) => (
              <li key={line}>{line}</li>
            ))}
            <li>{s.schedule}</li>
          </ul>
        </Callout>
      </div>

      {offers.length === 0 ? (
        <p className="text-sm text-muted">No RFQ has been marked sent for this package yet.</p>
      ) : (
        <ComparisonTable title="Suppliers side by side" columns={offers.length}>
            <thead>
              <tr className="border-b border-divider bg-rail">
                <th scope="col" className={`${th} ${pinned} w-28 bg-rail sm:w-36`}>Measure</th>
                {offers.map(({ o, i }) => (
                  <th key={o.rfqId} scope="col" className={supplierHeading}>
                    <span className="block font-semibold text-fg">{i.supplierName}</span>
                    <Link href={`${packageHref}/rfqs/${i.rfqId}?rev=${i.rfqRevisionNo}`} className="font-mono text-xs font-normal text-link underline">
                      {i.rfqReference}
                    </Link>
                    <span className="text-xs font-normal text-muted"> · rev {i.rfqRevisionNo}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-divider">
              <tr>
                <th scope="row" className={rowHeading}>Status</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={td}>
                    <span className="flex flex-wrap gap-1">
                      <Badge tone={STATE_TONES[o.state]}>{STATES[o.state]}</Badge>
                      {s.lowestCostRfqIds.includes(o.rfqId) ? <Badge tone="info">Lowest landed total</Badge> : null}
                      {s.fastestRfqIds.includes(o.rfqId) && s.fastestRfqIds.length < s.comparableRfqIds.length ? <Badge tone="info">Shortest lead time</Badge> : null}
                    </span>
                    {o.reasons.length > 0 ? (
                      <ul className="mt-2 list-disc space-y-1 pl-4 text-fg">
                        {o.reasons.map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    ) : null}
                    {o.cautions.length > 0 ? (
                      <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-muted">
                        {o.cautions.map((r) => (
                          <li key={r}>{r}</li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                ))}
              </tr>
              <tr className="bg-canvas">
                <th scope="row" className={`${td} ${pinned} bg-canvas text-left font-semibold text-fg`}>Landed total</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={`${td} num`}>
                    {o.landedTotal ? (
                      <>
                        <span className="text-base font-semibold text-fg">{o.landedTotal}</span> {input.currency}
                        <span className="block text-xs text-muted">{o.taxTreatment === "included" ? "includes tax" : "no tax applies"}</span>
                      </>
                    ) : (
                      <span className="text-muted">{o.state === "no_quote" ? "—" : "Not comparable"}</span>
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={rowHeading}>Covered lines</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={`${td} num`}>
                    {o.coveredSubtotal === null ? "—" : `${o.coveredSubtotal} (${o.cells.filter((c) => c.state === "covered").length} of ${input.requested.length})`}
                  </td>
                ))}
              </tr>
              {ADJUSTMENTS.map((key) => (
                <tr key={key}>
                  <th scope="row" className={rowHeading}>{ADJUSTMENT_LABELS[key]}</th>
                  {offers.map(({ o }) => {
                    const a = o.adjustments[key];
                    return (
                      <td key={o.rfqId} className={`${td} num`}>
                        {o.state === "no_quote" ? (
                          "—"
                        ) : a.status === "known" ? (
                          `${key === "discount" ? "−" : ""}${a.amount}${a.counted ? "" : " (already in prices)"}`
                        ) : a.status === "unknown" ? (
                          <span className="font-medium text-warning">Not stated</span>
                        ) : (
                          <span className="text-muted">Does not apply</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr>
                <th scope="row" className={rowHeading}>Lead time</th>
                {offers.map(({ o }) => (
                  <td key={o.rfqId} className={td}>
                    {o.state === "no_quote" ? (
                      "—"
                    ) : o.leadTime.days === null ? (
                      <span className="font-medium text-warning">Not stated</span>
                    ) : (
                      <>
                        {o.leadTime.days} days{" "}
                        <span className={o.leadTime.trigger === "unknown" ? "font-medium text-warning" : "text-muted"}>
                          {o.leadTime.trigger === "unknown" ? "(starting point not stated)" : LEAD_TIME_TRIGGERS[o.leadTime.trigger].toLowerCase()}
                        </span>
                        {o.leadTime.source ? <span className="block text-xs text-muted">Source: {o.leadTime.source}</span> : null}
                      </>
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={rowHeading}>Valid until</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={td}>{i.quote ? (i.quote.validUntil ?? "Not stated") : "—"}</td>
                ))}
              </tr>
              <tr>
                <th scope="row" className={rowHeading}>Terms</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={`${td} text-fg`}>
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
                <th scope="row" className={rowHeading}>Evidence</th>
                {offers.map(({ o, i }) => (
                  <td key={o.rfqId} className={td}>
                    {i.quote ? (
                      <>
                        <Link href={`${packageHref}/rfqs/${i.rfqId}/quotes/${i.quote.id}`} className="font-medium text-link underline">
                          Quote revision {i.quote.revisionNo}
                        </Link>
                        <span className="block text-xs text-muted">
                          {[EVIDENCE[i.quote.evidence.kind], i.quote.evidence.filename, i.quote.evidence.sourceRef].filter(Boolean).join(" · ")}
                        </span>
                        <span className="block text-xs text-muted">Reviewed by {i.quote.reviewedByName}</span>
                      </>
                    ) : (
                      <span className="text-muted">{REPLIES[i.replyStatus]}</span>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
        </ComparisonTable>
      )}

      {quoted.length > 0 ? (
        <ComparisonTable title="Line coverage" columns={quoted.length}>
            <thead>
              <tr className="border-b border-divider bg-rail">
                <th scope="col" className={`${th} ${pinned} w-28 bg-rail sm:w-36`}>Requested (scope rev {input.scopeRevisionNo})</th>
                {quoted.map(({ o, i }) => (
                  <th key={o.rfqId} scope="col" className={supplierHeading}>{i.supplierName}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-divider">
              {input.requested.map((r, index) => (
                <tr key={r.id}>
                  <th scope="row" className={`${td} ${pinned} bg-panel text-left font-normal`}>
                    <span className="font-medium text-fg">
                      {r.position}. {r.description}
                    </span>
                    <span className="block text-xs text-muted">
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
                            <span className={c.state === "covered" ? "font-medium text-fg" : "text-muted line-through"}>{c.amount}</span>
                            <span className="text-xs text-muted">
                              {" "}
                              {c.quotedQuantity} {c.quotedUnit} × {c.unitPrice}
                            </span>
                          </span>
                        ) : null}
                        {c.state !== "covered" ? <span className="block font-medium text-warning">{CELLS[c.state]}</span> : null}
                        {c.conversion ? (
                          <span className="block text-xs text-muted">
                            1 {c.quotedUnit} = {c.conversion.factor} {r.unit}, so {c.normalizedQuantity} {r.unit} at {c.normalizedUnitPrice}. Evidence: {c.conversion.evidence}
                          </span>
                        ) : null}
                        {c.substitution ? (
                          <span className="block text-xs text-muted">
                            Substitution{c.state === "covered" ? " approved" : ""}
                            {c.substitution.decidedBy ? ` by ${c.substitution.decidedBy}` : ""}
                            {c.substitution.note ? `: ${c.substitution.note}` : ""}
                          </span>
                        ) : null}
                        {c.sourceRef ? <span className="block text-xs text-muted">Source: {c.sourceRef}</span> : null}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
        </ComparisonTable>
      ) : null}

      {quoted.some(({ o }) => o.otherLines.length > 0) ? (
        <div className="rounded-lg border border-divider bg-canvas p-3 text-sm wrap-anywhere">
          <h3 className="font-semibold text-fg">Quoted lines left out of totals</h3>
          <dl className="mt-2 space-y-2">
            {quoted
              .filter(({ o }) => o.otherLines.length > 0)
              .map(({ o, i }) => (
                <Fragment key={o.rfqId}>
                  <dt className="font-medium text-fg">{i.supplierName}</dt>
                  {o.otherLines.map((l) => (
                    <dd key={l.position} className="text-fg">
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
