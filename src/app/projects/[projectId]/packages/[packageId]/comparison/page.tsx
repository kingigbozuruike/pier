import Link from "next/link";
import { nativeNotFound as notFound } from "@/server/not-found";
import { RecommendationForm, type Choice } from "@/components/comparison/forms";
import { ComparisonTables } from "@/components/comparison/tables";
import { Badge, Callout, Card, CardHeader, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { classifyChoice } from "@/server/comparison/comparator";
import { COMPARISON_LABELS, previewComparison } from "@/server/comparison/service";
import { AppError } from "@/server/errors";
import { reviewRecommendationAction } from "./actions";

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
          <>
            <Link href={`/projects/${projectId}`} className="underline">
              {view.pkg.project.name}
            </Link>{" "}
            /{" "}
            <Link href={packageHref} className="underline">
              {view.pkg.name}
            </Link>
          </>
        }
        title="Compare quotes"
        description="Review the package sourcing plan and the individual quotes it was built from."
      />
      <div className="space-y-6">
        {view.comparisonUnavailable ? (
          <Callout tone="warning" role="status" title="Comparison unavailable">
            {view.comparisonUnavailable}
          </Callout>
        ) : !c ? (
          <Callout tone="info" title="Nothing to compare yet">
            Review and lock the package scope, send RFQs, and review the quotes that come back. <Link href={packageHref} className="font-medium underline">Go to the package</Link>.
          </Callout>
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
            <Card>
              <CardHeader
                title="Current comparison"
                description={`Scope revision ${c.input.scopeRevisionNo} · ${c.input.currency ?? "no currency"} · as of ${formatDateTime(new Date(c.input.evaluatedAt))} · rules ${c.result.comparatorVersion}`}
              />
              <ComparisonTables packageHref={packageHref} input={c.input} result={c.result} />
            </Card>
            {c.input.offers.length > 0 ? (
              <Card>
                <CardHeader title="Record a decision" description={c.result.sourcingPlan
                  ? "Record a manual single-supplier choice or insufficient evidence. The package plan is saved separately in the same snapshot."
                  : "Your internal recommendation, saved with a locked copy of this comparison."} />
                <RecommendationForm submitAction={reviewRecommendationAction.bind(null, { projectId, packageId })} inputVersion={c.inputVersion} choices={choices} hasPackagePlan={Boolean(c.result.sourcingPlan)} />
              </Card>
            ) : null}
          </>
        )}

        {view.recommendations.length > 0 ? (
          <Card>
            <CardHeader title="Recorded decisions" description="Each is kept exactly as recorded, with the comparison it was based on." />
            <ul className="divide-y divide-slate-100">
              {view.recommendations.map((r, index) => (
                <li key={r.id}>
                  <Link href={`${packageHref}/comparison/${r.snapshotId}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 hover:bg-slate-50">
                    <span>
                      <span className="block font-medium text-ink">
                        {COMPARISON_LABELS.MANUAL_DECISION}: {COMPARISON_LABELS.OUTCOMES[r.outcome]}
                        {r.selectedSupplierName ? `: ${r.selectedSupplierName}` : ""}
                      </span>
                      <span className="block text-sm text-slate-500">
                        {r.reviewedByName} · {formatDateTime(r.reviewedAt)}
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      {index === 0 ? <Badge tone="info">Latest</Badge> : <Badge>Replaced</Badge>}
                      {r.staleReasons.length > 0 ? <Badge tone="warning">Out of date</Badge> : index === 0 ? <Badge tone="success">Current</Badge> : null}
                      <span aria-hidden className="text-slate-400">
                        →
                      </span>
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
