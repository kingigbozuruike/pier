import Link from "next/link";
import { notFound } from "next/navigation";
import { PackageDetailsForm, ReviewScopeForm, StartRevisionButton, UploadTakeoffForm } from "@/components/package/forms";
import { CreateRfqForm } from "@/components/rfq/forms";
import { TakeoffTable } from "@/components/package/takeoff-table";
import { Badge, Card, CardHeader, Callout, EmptyState, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { DELIVERY_BASES } from "@/server/packages/options";
import { getPackageView } from "@/server/packages/service";
import { listReplyStatuses, type RfqReplySummary } from "@/server/quotes/service";
import { listRfqs } from "@/server/rfqs/service";
import { findPackageSourcingRun } from "@/server/sourcing/workspace";
import { listSuppliers } from "@/server/suppliers/service";

type Search = Record<string, string | string[] | undefined>;
const count = (search: Search, key: string) => {
  const value = Number(typeof search[key] === "string" ? search[key] : NaN);
  return Number.isInteger(value) && value >= 0 ? value : null;
};

function ReplyBadge({ reply, revisionNo }: { reply?: RfqReplySummary; revisionNo: number }) {
  if (!reply || reply.status === "awaiting") return <Badge>Awaiting reply to rev {revisionNo}</Badge>;
  if (reply.status === "declined") return <Badge tone="warning">Declined</Badge>;
  if (reply.status === "no_bid") return <Badge tone="warning">No bid</Badge>;
  if (reply.openQuoteId) return <Badge tone="info">Quote to review</Badge>;
  return reply.activeQuoteId ? <Badge tone="success">Quote reviewed</Badge> : <Badge tone="info">Quote received</Badge>;
}

export default async function PackagePage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; packageId: string }>;
  searchParams: Promise<Search>;
}) {
  const { projectId, packageId } = await params;
  const search = await searchParams;
  const actor = await requireActor();
  const rev = count(search, "rev");
  const view = await getPackageView(actor, packageId, rev ?? undefined).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (view.pkg.project.id !== projectId) notFound();

  const { pkg, revision, lines, imports } = view;
  const base = `/projects/${pkg.project.id}/packages/${pkg.id}`;
  const editable = revision.status === "draft";
  const selected = lines.filter((l) => l.selected);
  const withIssues = lines.filter((l) => l.issues.length > 0);
  const lookAlikes = selected.filter((l) => l.lookAlikePositions.length > 0);
  const added = count(search, "added");
  const attention = count(search, "attention");

  const hasReviewedScope = view.reviewedRevisionNos.length > 0;
  const sourcingRunId = await findPackageSourcingRun(actor, pkg.id, revision.id);
  const rfqs = hasReviewedScope ? await listRfqs(actor, pkg.id) : [];
  const showComparison = view.isLatest && rfqs.some((q) => q.sent);
  const replyStatuses = hasReviewedScope ? await listReplyStatuses(actor, pkg.id) : new Map();
  const suppliers = hasReviewedScope ? await listSuppliers(actor) : [];
  const unused = suppliers.filter((s) => !rfqs.some((q) => q.supplierId === s.id)).map((s) => ({ id: s.id, name: s.name }));

  const blockers: string[] = [];
  if (!revision.currency) blockers.push("Choose the package currency in Package details.");
  if (selected.length === 0) blockers.push(lines.length === 0 ? "Upload a takeoff CSV." : "Put at least one line in scope.");
  const warnings: string[] = [];
  if (withIssues.length > 0) {
    warnings.push(
      withIssues.length === 1
        ? "1 line has a problem and is left out of scope. Fix and add it, or leave it out."
        : `${withIssues.length} lines have problems and are left out of scope. Fix and add them, or leave them out.`,
    );
  }
  if (lookAlikes.length > 0) {
    warnings.push(`${lookAlikes.length} ${lookAlikes.length === 1 ? "line in scope looks" : "lines in scope look"} the same as another line. Check they are both meant.`);
  }
  if (!revision.needBy || !revision.deliveryBasis) {
    warnings.push("Need-by date or delivery basis is not set. You can review now, but each RFQ will need them before it is final.");
  }

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link href="/" className="hover:underline">
              Projects
            </Link>{" "}
            /{" "}
            <Link href={`/projects/${pkg.project.id}`} className="hover:underline">
              {pkg.project.name}
            </Link>
          </>
        }
        title={pkg.name}
        description={`Revision ${revision.revisionNo}${revision.reviewedAt ? ` · Reviewed by ${revision.reviewedByName} on ${formatDateTime(revision.reviewedAt)}` : ""}`}
        actions={
          editable ? (
            <Link href={lines.length === 0 ? "#takeoff-files" : !revision.currency ? "#package-details" : "#review-scope"} className="btn btn-primary">
              {lines.length === 0 ? "Add a takeoff" : !revision.currency ? "Set package currency" : blockers.length ? "See review checks" : "Review scope"}
            </Link>
          ) : view.isLatest ? <StartRevisionButton projectId={pkg.project.id} packageId={pkg.id} /> : null
        }
      />

      <div className="space-y-6">
        <nav aria-label="Package sections" className="flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-divider py-3 text-sm">
          <Badge tone={editable ? "warning" : "success"}>{editable ? "Draft scope" : "Reviewed and locked"}</Badge>
          {sourcingRunId && <Link href={`/sourcing/${sourcingRunId}`} className="font-medium text-link hover:underline">Sourcing run</Link>}
          <Link href="#scope-lines" className="font-medium text-link hover:underline">Scope lines</Link>
          <Link href="#package-details" className="font-medium text-link hover:underline">Package details</Link>
          {view.isLatest ? <Link href="#supplier-requests" className="font-medium text-link hover:underline">Supplier requests</Link> : null}
          {showComparison ? <Link href="#quote-comparison" className="font-medium text-link hover:underline">Quote comparison</Link> : null}
          {view.reviewedRevisionNos.some((no) => no !== revision.revisionNo) ? (
            <Link href="#scope-history" className="font-medium text-link hover:underline">Scope history</Link>
          ) : null}
        </nav>
        {!view.isLatest ? (
          <Callout tone="info" title={`You are viewing revision ${revision.revisionNo}, an earlier reviewed scope`}>
            It is kept exactly as reviewed. <Link href={base} className="font-medium underline">Go to the current revision</Link>.
          </Callout>
        ) : null}
        {search.reviewed === "1" && !editable ? (
          <Callout tone="success" role="status" title="Scope reviewed and locked">
            Next: choose suppliers and prepare their RFQs below.
          </Callout>
        ) : null}
        {added !== null && editable ? (
          <Callout tone="success" role="status" title={`${added} ${added === 1 ? "line" : "lines"} added from the takeoff`}>
            {attention ? `${attention} ${attention === 1 ? "needs attention and was" : "need attention and were"} left out of scope. ` : ""}
            {count(search, "blank") ? `${count(search, "blank")} blank ${count(search, "blank") === 1 ? "row was" : "rows were"} skipped. ` : ""}
            Nothing else was dropped.
          </Callout>
        ) : null}
        {editable && view.reviewedRevisionNos.length > 0 ? (
          <Callout tone="info">
            This draft does not change revision {view.reviewedRevisionNos[0]}, which stays reviewed until you review this one.{" "}
            <Link href={`${base}?rev=${view.reviewedRevisionNos[0]}`} className="font-medium underline">
              View revision {view.reviewedRevisionNos[0]}
            </Link>
          </Callout>
        ) : null}

        <div id="scope-lines" className="scroll-mt-16">
          <Card>
            <CardHeader
              title="Scope lines"
              description={lines.length > 0 ? "Every imported line is kept, including lines left out of scope." : undefined}
              actions={lines.length > 0 ? (
                <>
                  <Badge tone="success">{selected.length} in scope</Badge>
                  <Badge>{lines.length - selected.length} left out</Badge>
                </>
              ) : null}
            />
            {lines.length === 0 ? (
              <EmptyState title="No takeoff lines yet">
                Lines appear here after you upload a CSV and map its columns.
              </EmptyState>
            ) : (
              <TakeoffTable
                lines={lines}
                projectId={pkg.project.id}
                packageId={pkg.id}
                expectedVersion={revision.lockVersion}
                editable={editable}
              />
            )}
          </Card>
        </div>

        <div className={editable ? "grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_18rem] xl:grid-cols-[minmax(0,1fr)_20rem]" : "space-y-6"}>
          <div className="min-w-0 space-y-6">
            <section id="takeoff-files" className="card scroll-mt-16">
              <CardHeader title="Takeoff files" description="Originals are stored privately and never changed." />
              {imports.length > 0 ? (
                <ul className="divide-y divide-divider border-b border-divider">
                  {imports.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 text-sm">
                      <span className="min-w-0 wrap-anywhere">
                        <span className="font-medium text-fg">{i.filename}</span>
                        <span className="block text-muted">
                          {i.rowCount} rows · uploaded by {i.createdByName} on {formatDateTime(i.createdAt)}
                          {i.blankRowCount ? ` · ${i.blankRowCount} blank skipped` : ""}
                        </span>
                      </span>
                      <span className="flex flex-wrap items-center gap-3">
                        {i.mapped ? (
                          <Badge tone="success">Imported</Badge>
                        ) : (
                          <Link href={`${base}/imports/${i.id}`} className="font-medium text-link underline">
                            {editable ? "Choose columns" : "Not imported"}
                          </Link>
                        )}
                        <a href={`/artifacts/${i.artifactId}`} className="text-link underline">
                          Download original
                        </a>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {editable ? (
                <UploadTakeoffForm projectId={pkg.project.id} packageId={pkg.id} />
              ) : imports.length === 0 ? (
                <EmptyState title="No takeoff files" />
              ) : null}
            </section>

            <section id="package-details" className="card scroll-mt-16">
              <CardHeader title="Package details" description="Currency, timing and delivery that every supplier quotes against." />
              {editable ? (
                <PackageDetailsForm
                  projectId={pkg.project.id}
                  packageId={pkg.id}
                  expectedVersion={revision.lockVersion}
                  details={{
                    name: pkg.name,
                    currency: revision.currency,
                    needBy: revision.needBy,
                    deliveryBasis: revision.deliveryBasis,
                    deliveryLocation: revision.deliveryLocation,
                    deliveryNotes: revision.deliveryNotes,
                  }}
                />
              ) : (
                <dl className="grid gap-x-6 gap-y-3 px-5 py-4 text-sm sm:grid-cols-2">
                  {[
                    ["Currency", revision.currency],
                    ["Need-by date", revision.needBy],
                    ["Delivery basis", revision.deliveryBasis ? DELIVERY_BASES[revision.deliveryBasis] : null],
                    ["Delivery location", revision.deliveryLocation],
                    ["Delivery notes", revision.deliveryNotes],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-muted">{label}</dt>
                      <dd className="wrap-anywhere text-fg">{value ?? <span className="text-muted">Not set</span>}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          </div>
          {editable ? (
            <div id="review-scope" className="scroll-mt-16 lg:sticky lg:top-16">
              <Card>
                <CardHeader title="Review scope" description="Lock what suppliers will be asked to price." />
                <ReviewScopeForm
                  key={revision.lockVersion}
                  projectId={pkg.project.id}
                  packageId={pkg.id}
                  expectedVersion={revision.lockVersion}
                  blockers={blockers}
                  warnings={warnings}
                  selectedCount={selected.length}
                  excludedCount={lines.length - selected.length}
                />
              </Card>
            </div>
          ) : null}
        </div>

        {view.reviewedRevisionNos.some((no) => no !== revision.revisionNo) ? (
          <div id="scope-history" className="scroll-mt-16">
            <Card>
              <CardHeader title="Scope history" description="Reviewed revisions are preserved exactly as locked." />
              <ul className="flex flex-wrap gap-2 p-4">
                {view.reviewedRevisionNos.filter((no) => no !== revision.revisionNo).map((no) => (
                  <li key={no}><Link href={`${base}?rev=${no}`} className="btn btn-secondary btn-sm">Revision {no}</Link></li>
                ))}
              </ul>
            </Card>
          </div>
        ) : null}

        {view.isLatest ? (
          <section id="supplier-requests" className="card scroll-mt-16">
            <CardHeader
              title="Supplier requests"
              description={
                hasReviewedScope
                  ? `One request per supplier, drafted from reviewed scope revision ${view.reviewedRevisionNos[0]}. You send each one yourself.`
                  : "Review and lock the scope to start preparing RFQs."
              }
            />
            {rfqs.length > 0 ? (
              <ul className="divide-y divide-divider border-b border-divider">
                {rfqs.map((q) => (
                  <li key={q.id}>
                    <Link href={`${base}/rfqs/${q.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 hover:bg-hover">
                      <span>
                        <span className="block font-medium text-fg">{q.supplierName}</span>
                        <span className="block text-sm text-muted">
                          <span className="font-mono">{q.reference}</span> · rev {q.revisionNo} · {q.lineCount}{" "}
                          {q.lineCount === 1 ? "line" : "lines"}
                          {q.sent ? ` · rev ${q.sent.revisionNo} ${q.sent.source === "provider" ? "accepted by provider for" : "sent to"} ${q.sent.recipientName} on ${formatDateTime(q.sent.statedSentAt)}` : ""}
                        </span>
                      </span>
                      <span className="flex flex-wrap items-center gap-2">
                        {q.sent ? <ReplyBadge reply={replyStatuses.get(q.id)} revisionNo={q.sent.revisionNo} /> : null}
                        {replyStatuses.get(q.id)?.hasEarlierReply ? <Badge>Earlier replies · history</Badge> : null}
                        {q.outboundStatus ? (
                          <Badge>{q.outboundStatus === "provider_accepted" ? "Provider accepted" : q.outboundStatus.replace(/^./, (c) => c.toUpperCase())}</Badge>
                        ) : q.status === "marked_sent" ? (
                          <Badge tone="success">Marked sent</Badge>
                        ) : q.finalised ? (
                          <Badge tone="info">Ready to send</Badge>
                        ) : (
                          <Badge tone="warning">{q.sent ? "New revision in draft" : "Draft"}</Badge>
                        )}
                        <span aria-hidden className="text-muted">
                          →
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
            {showComparison ? (
              <div id="quote-comparison" className="flex scroll-mt-16 flex-wrap items-center justify-between gap-3 border-b border-divider bg-canvas px-5 py-3">
                <p className="text-sm text-muted">See reviewed quotes side by side and record your recommendation.</p>
                <Link href={`${base}/comparison`} className="btn btn-primary btn-sm">
                  Compare quotes
                </Link>
              </div>
            ) : null}
            {hasReviewedScope ? (
              unused.length > 0 ? (
                <CreateRfqForm projectId={pkg.project.id} packageId={pkg.id} suppliers={unused} />
              ) : (
                <p className="px-5 py-4 text-sm text-muted">
                  {suppliers.length === 0 ? "You have no suppliers yet. " : "Every supplier you have is on this package. "}
                  <Link href="/suppliers" className="font-medium text-link underline">
                    Add a supplier
                  </Link>
                </p>
              )
            ) : null}
          </section>
        ) : null}
      </div>
    </>
  );
}
