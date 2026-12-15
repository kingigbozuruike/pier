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
    <div>
      <dt className="text-xs font-medium text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-sm text-slate-900">{children ?? <span className="text-slate-400">Not stated</span>}</dd>
    </div>
  );
}

function ReadOnlyQuote({ view }: { view: QuoteView }) {
  const h = view.header;
  const cur = h.currency ?? "";
  const byId = new Map(view.requested.map((r) => [r.id, r]));
  return (
    <div className="space-y-5 px-5 py-4">
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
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
              {h.leadTimeSource ? <span className="block text-xs text-slate-500">{h.leadTimeSource}</span> : null}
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
      <div className="overflow-x-auto rounded-md border border-slate-200">
        <table className="table-base">
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">As quoted</th>
              <th scope="col" className="num">
                Qty
              </th>
              <th scope="col">Unit</th>
              <th scope="col" className="num">
                Unit price
              </th>
              <th scope="col" className="num">
                Computed
              </th>
              <th scope="col" className="num">
                Stated
              </th>
              <th scope="col">Requested line</th>
            </tr>
          </thead>
          <tbody>
            {view.lines.map((l) => {
              const want = l.match?.rfqLineId ? byId.get(l.match.rfqLineId) : undefined;
              const differs = l.quotedLineTotal !== null && Number(l.quotedLineTotal) !== Number(l.computedLineTotal);
              return (
                <tr key={l.position}>
                  <td className="tabular-nums">{l.position}</td>
                  <td>
                    {l.description}
                    {l.supplierItemRef ? <span className="block text-xs text-slate-500">{l.supplierItemRef}</span> : null}
                    {l.isAlternate ? (
                      <span className="mt-1 block">
                        <Badge tone="info">Alternate</Badge> {l.alternateNote ? <span className="text-xs text-slate-600">{l.alternateNote}</span> : null}
                      </span>
                    ) : null}
                    {l.sourceRef ? <span className="block text-xs text-slate-500">Source: {l.sourceRef}</span> : null}
                  </td>
                  <td className="num">{l.quantity}</td>
                  <td>{l.unit}</td>
                  <td className="num">{l.unitPrice}</td>
                  <td className="num">{l.computedLineTotal}</td>
                  <td className="num">
                    {l.quotedLineTotal ?? <span className="text-slate-400">—</span>}
                    {differs ? (
                      <span className="mt-1 block">
                        <Badge tone="warning">Differs</Badge>
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {l.match ? (
                      <>
                        <Badge tone={l.match.status === "matched" ? "success" : "warning"}>{MATCH[l.match.status]}</Badge>
                        {want ? (
                          <span className="mt-1 block text-xs text-slate-700">
                            {want.position}. {want.description} · {want.quantity} {want.unit}
                          </span>
                        ) : null}
                        {l.match.conversionFactor ? (
                          <span className="block text-xs text-slate-500">
                            1 {l.unit} = {l.match.conversionFactor} {want?.unit} ({l.match.conversionEvidence})
                          </span>
                        ) : null}
                        {SUBSTITUTION[l.match.substitution] ? (
                          <span className="block text-xs text-slate-700">
                            {SUBSTITUTION[l.match.substitution]}
                            {l.match.substitutionDecidedBy ? ` by ${l.match.substitutionDecidedBy}` : ""}
                            {l.match.substitutionNote ? `: ${l.match.substitutionNote}` : ""}
                          </span>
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
      <dl className="ml-auto max-w-sm space-y-1 text-sm">
        <div className="flex justify-between gap-6">
          <dt className="text-slate-600">Lines (alternates excluded)</dt>
          <dd className="tabular-nums">
            {view.totals.lines} {cur}
          </dd>
        </div>
        {ADJUSTMENTS.map((key) => {
          const a = h.adjustments[key];
          return (
            <div key={key} className="flex justify-between gap-6">
              <dt className="text-slate-600">
                {ADJUSTMENT_LABELS[key]}
                {key === "tax" && a.status === "known" && h.taxBasis === "inclusive" ? " (already in the prices, not added)" : ""}
              </dt>
              <dd className="tabular-nums">
                {a.status === "known" ? `${key === "discount" ? "−" : ""}${a.amount} ${cur}` : <span className="text-slate-500">{ADJUSTMENT_STATUSES[a.status]}</span>}
              </dd>
            </div>
          );
        })}
        <div className="flex justify-between gap-6 border-t border-slate-200 pt-1 font-medium">
          <dt>Computed total</dt>
          <dd className="tabular-nums">
            {view.totals.computed !== null ? `${view.totals.computed} ${cur}` : <span className="font-normal text-slate-500">Not known</span>}
          </dd>
        </div>
        <div className="flex justify-between gap-6">
          <dt className="text-slate-600">Total stated on the quote</dt>
          <dd className="tabular-nums">{h.quotedTotal !== null ? `${h.quotedTotal} ${cur}` : <span className="text-slate-500">Not stated</span>}</dd>
        </div>
      </dl>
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
    return <p className="text-sm text-slate-600">Nothing to flag. Every requested line is answered, and the stated and computed amounts agree.</p>;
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
    <>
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
          <span className="flex flex-wrap items-center gap-2">
            <span>Quote revision {view.revisionNo}</span>
            <Badge tone={status.tone}>{status.label}</Badge>
            {view.answersSupersededRevision ? <Badge>Earlier revision · history</Badge> : view.isActive ? <Badge tone="success">Used for comparison</Badge> : null}
            <span>
              answers <span className="font-mono text-sm">{view.rfq.reference}</span> rev {view.rfq.revisionNo}
            </span>
          </span>
        }
      />
      <div className="space-y-6">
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
          <p className="text-sm text-slate-600">
            Other revisions:{" "}
            {others.map((r) => (
              <Link key={r.id} href={`${rfqHref}/quotes/${r.id}`} className="mr-3 font-medium text-pier-700 underline">
                rev {r.revisionNo} ({STATUS[r.status].label.toLowerCase()})
              </Link>
            ))}
          </p>
        ) : null}

        <Card>
          <CardHeader
            title="Evidence"
            description={`${SOURCE_KINDS[view.source.kind]}. Reply dated ${formatDateTime(view.reply.statedRepliedAt)}, entered by ${view.enteredByName}.`}
          />
          <div className="space-y-3 px-5 py-4 text-sm">
            {view.source.artifact ? (
              <p>
                <a href={`/artifacts/${view.source.artifact.id}`} className="font-medium text-pier-700 underline">
                  Download {view.source.artifact.filename}
                </a>{" "}
                <span className="text-slate-500">
                  ({Math.max(1, Math.round(view.source.artifact.byteSize / 1024))} KB · SHA-256 {view.source.artifact.sha256.slice(0, 12)}…)
                </span>
              </p>
            ) : null}
            {view.source.pastedExcerpt ? (
              <pre
                tabIndex={0}
                aria-label="Pasted text from the supplier"
                className="max-h-72 overflow-auto rounded-md border border-slate-200 bg-slate-50 p-3 font-mono text-[13px] whitespace-pre-wrap text-slate-900"
              >
                {view.source.pastedExcerpt}
              </pre>
            ) : null}
            {view.source.sourceRef ? <p className="text-slate-700">Source note: {view.source.sourceRef}</p> : null}
            {view.reply.note ? <p className="text-slate-700">Reply note: {view.reply.note}</p> : null}
            {editable ? (
              <details>
                <summary className="cursor-pointer font-medium text-pier-700">Wrong evidence? Replace it</summary>
                <div className="mt-3">
                  <ReplaceEvidenceForm key={view.lockVersion} route={route} quoteId={view.id} version={view.lockVersion} />
                </div>
              </details>
            ) : null}
          </div>
        </Card>

        {editable ? (
          <Card>
            <CardHeader
              title="Enter the quote"
              description="Type the values from the evidence. Pier does not read them from the file. Nothing is used for comparison until it is reviewed."
            />
            <QuoteEditor key={view.revisionNo} route={route} view={view} />
          </Card>
        ) : (
          <Card>
            <CardHeader title="Quote as entered" description="Quoted values are kept exactly as entered. Computed amounts are quantity times unit price, rounded once." />
            <ReadOnlyQuote view={view} />
          </Card>
        )}

        <Card>
          <CardHeader
            title="Checks"
            description={view.status === "captured" ? "Based on the last saved version." : "What a reviewer should know about this quote."}
          />
          <div className="space-y-4 px-5 py-4">
            <Findings view={view} />
            {editable ? (
              <div className="flex flex-wrap items-center gap-3">
                <SubmitForReviewButton route={route} quoteId={view.id} version={view.lockVersion} disabled={view.blockers.length > 0} />
                <span className="text-sm text-slate-600">Save any changes first. Sending for review closes the form until it is reopened.</span>
              </div>
            ) : null}
            {reviewable ? <ReopenQuoteButton route={route} quoteId={view.id} version={view.lockVersion} /> : null}
          </div>
        </Card>

        {reviewable ? (
          <Card>
            <CardHeader title="Review" description="Compare the entered values with the evidence above." />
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
    </>
  );
}
