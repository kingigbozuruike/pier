import { ClipboardCheck, Download, FileText, List } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { QuoteEditor } from "@/components/quote/editor";
import { ReopenQuoteButton, ReplaceEvidenceForm, ReviewQuoteForm, SubmitForReviewButton } from "@/components/quote/forms";
import { Badge, Callout, Card, CardHeader, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { ADJUSTMENTS, ADJUSTMENT_STATUSES, LEAD_TIME_TRIGGERS, TAX_BASES } from "@/server/quotes/options";
import { getQuoteView, type QuoteStatus, type QuoteView } from "@/server/quotes/service";

const STATUS: Record<QuoteStatus, { label: string; tone: "warning" | "info" | "success" | "neutral" }> = {
  captured: { label: "Being entered", tone: "warning" },
  needs_review: { label: "Needs review", tone: "info" },
  reviewed: { label: "Reviewed", tone: "success" },
  superseded: { label: "Superseded", tone: "neutral" },
};
const ADJUSTMENT_LABELS = { freight: "Freight", tax: "Tax", fees: "Other fees", discount: "Discount" } as const;
const SOURCE_KINDS = { artifact: "File from the supplier", pasted_excerpt: "Text pasted from the supplier", human_entry: "Entered from a direct conversation" };
const MATCH = { matched: "Answers", unmatched: "Not requested", ambiguous: "Unclear" } as const;
const SUBSTITUTION = { none: null, pending: "Substitute, not decided", approved: "Substitute, approved", rejected: "Substitute, rejected" } as const;

function Term({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm wrap-break-word text-fg">{children ?? <span className="text-muted">Not stated</span>}</dd>
    </div>
  );
}

function ReadOnlyQuote({ view }: { view: QuoteView }) {
  const h = view.header;
  const byId = new Map(view.requested.map((r) => [r.id, r]));
  return (
    <div className="space-y-6 p-4 sm:p-5">
      <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Term label="Supplier's quote number">{h.supplierQuoteRef}</Term>
        <Term label="Quote date">{h.quoteDate}</Term>
        <Term label="Valid until">{h.validUntil}</Term>
        <Term label="Currency">{h.currency}</Term>
        <Term label="Tax basis">{TAX_BASES[h.taxBasis]}</Term>
        <Term label="Payment terms">{h.paymentTerms}</Term>
        <Term label="Delivery terms">{h.deliveryTerms}</Term>
        <Term label="Lead time">
          {h.leadTimeDays === null ? null : (
            <>
              {h.leadTimeDays} days · {LEAD_TIME_TRIGGERS[h.leadTimeTrigger].toLowerCase()}
              {h.leadTimeSource ? <span className="block text-xs text-muted">{h.leadTimeSource}</span> : null}
            </>
          )}
        </Term>
        <Term label="Latest committed delivery date">
          {h.deliveryLatestDate ? (
            <>
              {h.deliveryLatestDate}
              <span className="block text-xs text-slate-500">{h.deliveryCommitmentSource}</span>
            </>
          ) : null}
        </Term>
      </dl>
      <section id="quote-lines" className="scroll-mt-16">
        <h3 id="saved-quote-lines" className="mb-2 text-base font-semibold text-fg">Quoted lines</h3>
        <div role="region" aria-labelledby="saved-quote-lines" tabIndex={0} className="overflow-x-auto rounded-lg border border-divider">
          <table className="table-base min-w-[42rem] [&_tbody_tr:last-child_td]:border-b-0">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col" className="w-1/4">As quoted</th>
                <th scope="col" className="num">
                  Qty
                </th>
                <th scope="col">Unit</th>
                <th scope="col" className="num">
                  Unit price
                </th>
                <th scope="col" className="num">
                  Computed total
                </th>
                <th scope="col" className="num">
                  Stated total
                </th>
                <th scope="col" className="w-1/4">Requested line</th>
              </tr>
            </thead>
            <tbody>
              {view.lines.map((l) => {
                const want = l.match?.rfqLineId ? byId.get(l.match.rfqLineId) : undefined;
                const differs = l.quotedLineTotal !== null && Number(l.quotedLineTotal) !== Number(l.computedLineTotal);
                return (
                  <tr key={l.position}>
                    <td className="tabular-nums text-muted">{l.position}</td>
                    <td className="wrap-anywhere font-medium text-fg">
                      {l.description}
                      {l.supplierItemRef ? <span className="block text-xs text-muted">{l.supplierItemRef}</span> : null}
                      {l.isAlternate ? (
                        <span className="mt-1 block">
                          <Badge tone="info">Alternate</Badge> {l.alternateNote ? <span className="text-xs text-muted">{l.alternateNote}</span> : null}
                        </span>
                      ) : null}
                      {l.sourceRef ? <span className="block text-xs text-muted">Source: {l.sourceRef}</span> : null}
                    </td>
                    <td className="num">{l.quantity}</td>
                    <td>{l.unit}</td>
                    <td className="num">{l.unitPrice}</td>
                    <td className="num">{l.computedLineTotal}</td>
                    <td className="num">
                      {l.quotedLineTotal ?? <span className="text-muted">Not stated</span>}
                      {differs ? (
                        <span className="mt-1 block">
                          <Badge tone="warning">Differs</Badge>
                        </span>
                      ) : null}
                    </td>
                    <td className="wrap-anywhere">
                      {l.match ? (
                        <>
                          <Badge tone={l.match.status === "matched" ? "success" : "warning"}>{MATCH[l.match.status]}</Badge>
                          {want ? (
                            <span className="mt-1 block text-xs text-muted">
                              {want.position}. {want.description} · {want.quantity} {want.unit}
                            </span>
                          ) : null}
                          {l.match.conversionFactor ? (
                            <span className="block text-xs text-muted">
                              1 {l.unit} = {l.match.conversionFactor} {want?.unit} ({l.match.conversionEvidence})
                            </span>
                          ) : null}
                          {l.match.substitution !== "none" ? (
                            <div className="mt-1">
                              <Badge tone={l.match.substitution === "approved" ? "success" : "warning"}>{SUBSTITUTION[l.match.substitution]}</Badge>
                              {l.match.substitutionDecidedBy || l.match.substitutionNote ? (
                                <span className="block text-xs text-muted">
                                  {[l.match.substitutionDecidedBy, l.match.substitutionNote].filter(Boolean).join(" · ")}
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <Badge tone="danger">Not decided</Badge>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
      {h.remarks ? (
        <dl>
          <Term label="Remarks">
            <span className="whitespace-pre-wrap">{h.remarks}</span>
          </Term>
        </dl>
      ) : null}
    </div>
  );
}

function SavedTotals({ view }: { view: QuoteView }) {
  const h = view.header;
  const cur = h.currency ?? "";
  return (
    <div className="space-y-4 p-4 sm:p-5">
      <dl className="grid grid-cols-2 divide-x divide-divider rounded-lg border border-divider bg-canvas">
        <div className="p-3 sm:p-4">
          <dt className="text-xs font-medium text-muted">Total stated on the quote</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {h.quotedTotal !== null ? `${h.quotedTotal} ${cur}` : <span className="text-sm font-medium text-muted">Not stated</span>}
          </dd>
        </div>
        <div className="p-3 sm:p-4">
          <dt className="text-xs font-medium text-muted">Computed total</dt>
          <dd className="mt-1 text-lg font-semibold tabular-nums text-fg">
            {view.totals.computed !== null ? `${view.totals.computed} ${cur}` : <span className="text-sm font-medium text-muted">Not known</span>}
          </dd>
        </div>
      </dl>
      <dl className="divide-y divide-divider text-sm">
        <div className="flex justify-between gap-4 py-2">
          <dt className="text-muted">Lines (alternates excluded)</dt>
          <dd className="tabular-nums">
            {view.totals.lines} {cur}
          </dd>
        </div>
        {ADJUSTMENTS.map((key) => {
          const a = h.adjustments[key];
          return (
            <div key={key} className="flex justify-between gap-4 py-2">
              <dt className="text-muted">
                {ADJUSTMENT_LABELS[key]}
                {key === "tax" && a.status === "known" && h.taxBasis === "inclusive" ? " (already in the prices, not added)" : ""}
              </dt>
              <dd className="text-right tabular-nums">
                {a.status === "known" ? `${key === "discount" ? "−" : ""}${a.amount} ${cur}` : <span className="text-muted">{ADJUSTMENT_STATUSES[a.status]}</span>}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

function Findings({ view }: { view: QuoteView }) {
  const group = (title: string, tone: "danger" | "warning" | "info", items: string[]) =>
    items.length > 0 ? (
      <Callout tone={tone} title={title}>
        <ul className="list-disc space-y-0.5 pl-5">
          {items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Callout>
    ) : null;
  if (view.blockers.length + view.discrepancies.length + view.warnings.length === 0) {
    return <p className="text-sm text-muted">Nothing to flag. Every requested line is answered, and the stated and computed amounts agree.</p>;
  }
  return (
    <div className="space-y-3">
      {group("Fix before review", "danger", view.blockers)}
      {group("Quoted and computed amounts differ", "warning", view.discrepancies)}
      {group("This will limit how the quote can be compared", "info", view.warnings)}
    </div>
  );
}

export default async function QuotePage({ params }: { params: Promise<{ projectId: string; packageId: string; rfqId: string; quoteId: string }> }) {
  const { projectId, packageId, rfqId, quoteId } = await params;
  const actor = await requireActor();
  const view = await getQuoteView(actor, quoteId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (view.rfq.id !== rfqId || view.pkg.id !== packageId || view.pkg.project.id !== projectId) notFound();

  const route = { projectId, packageId, rfqId };
  const packageHref = `/projects/${projectId}/packages/${packageId}`;
  const rfqHref = `${packageHref}/rfqs/${rfqId}`;
  const status = STATUS[view.status];
  const active = view.revisions.find((r) => r.isActive && r.id !== view.id && r.rfqRevisionNo === view.rfq.revisionNo);
  const editable = view.status === "captured" && !view.answersSupersededRevision;
  const reviewable = view.status === "needs_review" && !view.answersSupersededRevision;
  const others = view.revisions.filter((r) => r.id !== view.id);

  return (
    <div>
      <PageHeader
        eyebrow={
          <>
            <Link href={packageHref} className="hover:underline">
              {view.pkg.name}
            </Link>{" "}
            /{" "}
            <Link href={rfqHref} className="hover:underline">
              RFQ for {view.rfq.supplierName}
            </Link>
          </>
        }
        title={`Quote from ${view.rfq.supplierName}`}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium text-fg">Quote revision {view.revisionNo}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
            {view.answersSupersededRevision ? <Badge>Earlier revision · history</Badge> : view.isActive ? <Badge tone="success">Used for comparison</Badge> : null}
            <span>
              Answers <span className="font-mono text-xs">{view.rfq.reference}</span> · RFQ revision {view.rfq.revisionNo}
            </span>
          </span>
        }
      />
      <div className="space-y-5">
        {view.answersSupersededRevision ? (
          <Callout tone="info" title="Earlier RFQ revision">
            This quote is kept as history and is not used for comparison.
          </Callout>
        ) : view.status === "reviewed" ? (
          <Callout tone="success" title="Reviewed and locked">
            {view.reviewedByName} reviewed this on {formatDateTime(view.reviewedAt!)}. It is the quote used for comparison. If the supplier
            revises it, record a new reply on the RFQ; this revision is kept.
          </Callout>
        ) : null}
        {view.status === "superseded" ? (
          <Callout tone="info" title="Superseded">
            A later revision replaced this one. It is kept exactly as {view.reviewedByName} reviewed it on {formatDateTime(view.reviewedAt!)}.
          </Callout>
        ) : null}
        {others.length > 0 ? (
          <nav aria-label="Other quote revisions" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted">
            <span className="font-medium text-fg">Other revisions</span>
            {others.map((r) => (
              <Link key={r.id} href={`${rfqHref}/quotes/${r.id}`} className="font-medium text-link underline">
                rev {r.revisionNo} ({STATUS[r.status].label.toLowerCase()})
              </Link>
            ))}
          </nav>
        ) : null}

        <nav aria-label="On this quote" className="flex flex-wrap gap-1 border-y border-divider py-1">
          <a href="#quote-evidence" className="btn btn-ghost btn-sm">
            <FileText aria-hidden="true" size={16} /> Evidence
          </a>
          <a href="#quote-lines" className="btn btn-ghost btn-sm">
            <List aria-hidden="true" size={16} /> Quoted lines
          </a>
          <a href="#quote-checks" className="btn btn-ghost btn-sm">
            <ClipboardCheck aria-hidden="true" size={16} /> Checks{view.status === "needs_review" ? " and review" : ""}
          </a>
        </nav>

        <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_17rem] 2xl:grid-cols-[minmax(0,1fr)_19rem]">
          <aside id="quote-evidence" aria-label="Supplier evidence" className="min-w-0 scroll-mt-16 xl:sticky xl:top-16 xl:col-start-2 xl:row-start-1 xl:has-[details[open]]:static">
            <Card>
              <CardHeader title="Evidence" description={SOURCE_KINDS[view.source.kind]} />
              <div className="space-y-4 p-4 text-sm wrap-anywhere">
                {view.source.artifact ? (
                  <div className="rounded-lg border border-divider bg-canvas p-3">
                    <a href={`/artifacts/${view.source.artifact.id}`} className="flex items-start gap-2 font-medium text-link underline">
                      <Download aria-hidden="true" size={16} className="mt-0.5 shrink-0" />
                      <span>Download {view.source.artifact.filename}</span>
                    </a>
                    <span className="mt-2 block font-mono text-xs text-muted">
                      {Math.max(1, Math.round(view.source.artifact.byteSize / 1024))} KB · SHA-256 {view.source.artifact.sha256.slice(0, 12)}…
                    </span>
                  </div>
                ) : null}
                {view.source.pastedExcerpt ? (
                  <pre
                    tabIndex={0}
                    aria-label="Pasted text from the supplier"
                    className="max-h-64 overflow-auto rounded-lg border border-divider bg-canvas p-3 font-mono text-[13px] whitespace-pre-wrap text-fg"
                  >
                    {view.source.pastedExcerpt}
                  </pre>
                ) : null}
                <dl className="space-y-3">
                  <Term label="Reply dated">{formatDateTime(view.reply.statedRepliedAt)}</Term>
                  <Term label="Entered by">{view.enteredByName}</Term>
                  {view.source.sourceRef ? <Term label="Source note">{view.source.sourceRef}</Term> : null}
                  {view.reply.note ? <Term label="Reply note">{view.reply.note}</Term> : null}
                </dl>
                {view.status === "captured" ? (
                  <details className="border-t border-divider pt-3">
                    <summary className="cursor-pointer font-medium text-link">Wrong evidence? Replace it</summary>
                    <div className="mt-3">
                      <ReplaceEvidenceForm key={view.lockVersion} route={route} quoteId={view.id} version={view.lockVersion} />
                    </div>
                  </details>
                ) : null}
              </div>
            </Card>
          </aside>

          <div className="min-w-0 xl:col-start-1 xl:row-start-1">
            {view.status === "captured" ? (
              <Card className="overflow-hidden">
                <CardHeader
                  title="Enter the quote"
                  description="Type the values from the evidence. Pier does not read them from the file. Nothing is used for comparison until it is reviewed."
                />
                <QuoteEditor key={view.revisionNo} route={route} view={view} />
              </Card>
            ) : (
              <Card>
                <CardHeader
                  title="Quote as entered"
                  description="Quoted values are kept exactly as entered. Computed line amounts are quantity times unit price, rounded once."
                />
                <ReadOnlyQuote view={view} />
              </Card>
            )}
          </div>
        </div>

        <div id="quote-checks" className="grid scroll-mt-16 items-start gap-5 lg:grid-cols-2">
          <Card className="min-w-0">
            <CardHeader
              title="Saved totals"
              description={view.status === "captured" ? "Updates when you save the quote." : "Both figures are retained for this revision."}
            />
            <SavedTotals view={view} />
          </Card>
          <div className="min-w-0 space-y-5">
            <Card>
              <CardHeader
                title="Checks"
                description={view.status === "captured" ? "Based on the last saved version." : "What a reviewer should know about this quote."}
              />
              <div className="space-y-4 p-4 wrap-anywhere sm:p-5">
                <Findings view={view} />
                {view.status === "captured" ? (
                  <div className="space-y-3 border-t border-divider pt-4">
                    <SubmitForReviewButton route={route} quoteId={view.id} version={view.lockVersion} disabled={view.blockers.length > 0} />
                    <p className="text-sm text-muted">Save any changes first. Sending for review closes the form until it is reopened.</p>
                  </div>
                ) : null}
                {view.status === "needs_review" ? <ReopenQuoteButton route={route} quoteId={view.id} version={view.lockVersion} /> : null}
              </div>
            </Card>

            {view.status === "needs_review" ? (
              <Card>
                <CardHeader title="Review" description="Check the quote against the supplier evidence before locking this revision." />
                <ReviewQuoteForm
                  route={route}
                  quoteId={view.id}
                  version={view.lockVersion}
                  hasDiscrepancies={view.discrepancies.length > 0}
                  replacesRevisionNo={active?.revisionNo ?? null}
                />
              </Card>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
