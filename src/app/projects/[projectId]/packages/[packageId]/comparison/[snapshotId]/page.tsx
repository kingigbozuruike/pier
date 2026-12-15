import Link from "next/link";
import { nativeNotFound as notFound } from "@/server/not-found";
import { ComparisonTables } from "@/components/comparison/tables";
import { Callout, Card, CardHeader, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { COMPARISON_LABELS, EXPORT_NOTICE, getSnapshot } from "@/server/comparison/service";
import { AppError } from "@/server/errors";

export default async function SnapshotPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; packageId: string; snapshotId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { projectId, packageId, snapshotId } = await params;
  const search = await searchParams;
  const actor = await requireActor();
  const view = await getSnapshot(actor, snapshotId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (view.pkg.id !== packageId || view.pkg.project.id !== projectId) notFound();
  const packageHref = `/projects/${projectId}/packages/${packageId}`;
  const rec = view.recommendation;
  const outOfDate = rec.staleReasons.length > 0 || view.replaced;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link href={packageHref} className="underline">
              {view.pkg.name}
            </Link>{" "}
            /{" "}
            <Link href={`${packageHref}/comparison`} className="underline">
              Compare quotes
            </Link>
          </>
        }
        title="Recorded decision"
        description={`${EXPORT_NOTICE}.`}
        actions={
          <a href={`${packageHref}/comparison/${view.id}/download`} className="btn btn-secondary" download>
            Download internal export (CSV)
          </a>
        }
      />
      <div className="space-y-6">
        {search.recorded === "1" && !outOfDate ? (
          <Callout tone="success" role="status" title="Decision recorded">
            Nothing was sent to any supplier. You can download the internal export from this page.
          </Callout>
        ) : null}
        {outOfDate ? (
          <Callout tone="warning" role="status" title="This decision is out of date">
            <ul className="list-disc pl-4">
              {view.replaced ? <li>A later decision has been recorded for this package.</li> : null}
              {rec.staleReasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            <p className="mt-1">
              This page and its export still show exactly what was reviewed at the time.{" "}
              <Link href={`${packageHref}/comparison`} className="font-medium underline">
                See the current comparison
              </Link>
            </p>
          </Callout>
        ) : null}
        <Card>
          <CardHeader title={COMPARISON_LABELS.MANUAL_DECISION} />
          <dl className="grid gap-x-8 gap-y-3 px-5 py-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-slate-500">Outcome</dt>
              <dd className="font-medium text-ink">
                {COMPARISON_LABELS.OUTCOMES[rec.outcome]}
                {rec.selectedSupplierName ? `: ${rec.selectedSupplierName}` : ""}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Recorded by</dt>
              <dd className="text-ink">
                {rec.reviewedByName} · {formatDateTime(rec.reviewedAt)}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-slate-500">Reasons</dt>
              <dd className="whitespace-pre-wrap text-ink">{rec.rationale}</dd>
            </div>
          </dl>
        </Card>
        <Card>
          <CardHeader
            title="Comparison as reviewed"
            description={`Scope revision ${view.input.scopeRevisionNo} · ${view.input.currency ?? "no currency"} · as of ${formatDateTime(view.asOf)} · rules ${view.comparatorVersion}`}
          />
          <ComparisonTables packageHref={packageHref} input={view.input} result={view.result} />
          <p className="border-t border-slate-200 px-5 py-3 text-xs break-all text-slate-500">Input SHA-256 {view.inputSha256}</p>
        </Card>
      </div>
    </>
  );
}
