import { ChevronRight, Download, LockKeyhole } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ComparisonContext } from "@/components/comparison/context";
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
          <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 wrap-anywhere">
            <Link href={packageHref} className="hover:underline">
              {view.pkg.name}
            </Link>
            <ChevronRight aria-hidden="true" className="size-3 shrink-0" />
            <Link href={`${packageHref}/comparison`} className="hover:underline">
              Compare quotes
            </Link>
          </nav>
        }
        title="Recorded decision"
        description={`${EXPORT_NOTICE}.`}
        actions={
          <a href={`${packageHref}/comparison/${view.id}/download`} className="btn btn-secondary" download>
            <Download aria-hidden="true" className="size-4" />
            Download internal export (CSV)
          </a>
        }
      />
      <div className="space-y-5">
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
          <CardHeader title="Decision" description="The internal recommendation, kept as recorded." />
          <dl className="grid gap-x-8 gap-y-4 px-4 py-4 text-sm sm:grid-cols-2">
            <div className="min-w-0 wrap-anywhere">
              <dt className="text-xs font-semibold text-muted">Outcome</dt>
              <dd className="mt-1 font-semibold text-fg">
                {COMPARISON_LABELS.OUTCOMES[rec.outcome]}
                {rec.selectedSupplierName ? `: ${rec.selectedSupplierName}` : ""}
              </dd>
            </div>
            <div className="min-w-0 wrap-anywhere">
              <dt className="text-xs font-semibold text-muted">Recorded by</dt>
              <dd className="mt-1 text-fg">
                {rec.reviewedByName} · {formatDateTime(rec.reviewedAt)}
              </dd>
            </div>
            <div className="min-w-0 border-t border-divider pt-4 sm:col-span-2">
              <dt className="text-xs font-semibold text-muted">Reasons</dt>
              <dd className="mt-1 wrap-anywhere whitespace-pre-wrap text-fg">{rec.rationale}</dd>
            </div>
          </dl>
        </Card>
        <ComparisonContext scopeRevision={view.input.scopeRevisionNo} currency={view.input.currency} asOf={formatDateTime(view.asOf)} rules={view.comparatorVersion} />
        <Card className="min-w-0">
          <CardHeader
            title="Comparison as reviewed"
            description="Locked figures and evidence from the comparison used for this decision."
          />
          <ComparisonTables packageHref={packageHref} input={view.input} result={view.result} />
          <div className="flex items-start gap-2 border-t border-divider px-4 py-3 text-xs text-muted">
            <LockKeyhole aria-hidden="true" className="size-3.5 shrink-0" />
            <p className="min-w-0 wrap-anywhere"><span className="font-semibold">Input SHA-256</span>{" "}<code className="font-mono">{view.inputSha256}</code></p>
          </div>
        </Card>
      </div>
    </>
  );
}
