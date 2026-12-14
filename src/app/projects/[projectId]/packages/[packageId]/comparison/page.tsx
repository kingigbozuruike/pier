import { ArrowRight, ChevronRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ComparisonContext } from "@/components/comparison/context";
import { RecommendationForm, type Choice } from "@/components/comparison/forms";
import { ComparisonTables } from "@/components/comparison/tables";
import { Badge, Callout, Card, CardHeader, EmptyState, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { classifyChoice } from "@/server/comparison/comparator";
import { COMPARISON_LABELS, previewComparison } from "@/server/comparison/service";
import { AppError } from "@/server/errors";

export default async function ComparisonPage({ params }: { params: Promise<{ projectId: string; packageId: string }> }) {
  const { projectId, packageId } = await params;
  const actor = await requireActor();
  const view = await previewComparison(actor, packageId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (view.pkg.project.id !== projectId) notFound();
  const packageHref = `/projects/${projectId}/packages/${packageId}`;
  const c = view.comparison;
  const latest = view.recommendations[0];

  const choices: Choice[] = c
    ? c.result.offers.flatMap((o) => {
        const kind = classifyChoice(c.result, o.rfqId);
        if (!kind) return [];
        return [
          {
            rfqId: o.rfqId,
            supplierName: c.input.offers.find((i) => i.rfqId === o.rfqId)!.supplierName,
            kind,
            detail: o.landedTotal ? `Landed total ${o.landedTotal} ${c.input.currency}.` : `Not ranked: ${o.reasons.join(" ")}`,
          },
        ];
      })
    : [];

  return (
    <>
      <PageHeader
        eyebrow={
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 wrap-anywhere">
            <Link href={`/projects/${projectId}`} className="hover:underline">
              {view.pkg.project.name}
            </Link>
            <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
            <Link href={packageHref} className="hover:underline">
              {view.pkg.name}
            </Link>
          </nav>
        }
        title="Compare quotes"
        description="Reviewed quotes side by side, on today's date. Only complete, like-for-like offers are ranked; everything else is shown with the reason."
      />
      <div className="space-y-5">
        {!c ? (
          <Card>
            <EmptyState title="Nothing to compare yet">
              <p>Review and lock the package scope, send RFQs, and review the quotes that come back.</p>
              <Link href={packageHref} className="btn btn-secondary mt-4">Go to the package</Link>
            </EmptyState>
          </Card>
        ) : (
          <>
            {latest && latest.staleReasons.length > 0 ? (
              <Callout tone="warning" role="status" title="The last recorded decision is out of date">
                <ul className="list-disc pl-4">
                  {latest.staleReasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
                <p className="mt-1">It is kept as recorded. Record a new decision below if it should change.</p>
              </Callout>
            ) : null}
            {view.unsentRfqs > 0 ? (
              <Callout tone="info">
                {view.unsentRfqs} {view.unsentRfqs === 1 ? "RFQ has" : "RFQs have"} not been marked sent and {view.unsentRfqs === 1 ? "is" : "are"} not shown here.
              </Callout>
            ) : null}
            <ComparisonContext scopeRevision={c.input.scopeRevisionNo} currency={c.input.currency} asOf={`${c.input.asOfDate} UTC`} rules={c.result.comparatorVersion} />
            <Card className="min-w-0">
              <CardHeader
                title="Current comparison"
                description="Compare landed totals, commercial terms, and what each supplier quoted."
              />
              <ComparisonTables packageHref={packageHref} input={c.input} result={c.result} />
            </Card>
            {c.input.offers.length > 0 ? (
              <Card>
                <CardHeader title="Record a decision" description="Your internal recommendation, saved with a locked copy of this comparison." />
                <RecommendationForm route={{ projectId, packageId }} inputVersion={c.inputVersion} choices={choices} />
              </Card>
            ) : null}
          </>
        )}

        {view.recommendations.length > 0 ? (
          <Card>
            <CardHeader title="Recorded decisions" description="Each is kept exactly as recorded, with the comparison it was based on." />
            <ul className="divide-y divide-divider">
              {view.recommendations.map((r, index) => (
                <li key={r.id} className="group">
                  <Link href={`${packageHref}/comparison/${r.snapshotId}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 hover:bg-hover focus-visible:-outline-offset-2 group-last:rounded-b-xl">
                    <span className="min-w-0 wrap-anywhere">
                      <span className="block font-medium text-fg">
                        {COMPARISON_LABELS.OUTCOMES[r.outcome]}
                        {r.selectedSupplierName ? `: ${r.selectedSupplierName}` : ""}
                      </span>
                      <span className="block text-sm text-muted">
                        {r.reviewedByName} · {formatDateTime(r.reviewedAt)}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-2">
                      {index === 0 ? <Badge tone="info">Latest</Badge> : <Badge>Replaced</Badge>}
                      {r.staleReasons.length > 0 ? <Badge tone="warning">Out of date</Badge> : index === 0 ? <Badge tone="success">Current</Badge> : null}
                      <ArrowRight aria-hidden="true" className="size-4 text-muted" />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}
      </div>
    </>
  );
}
