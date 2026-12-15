import Link from "next/link";
import { notFound } from "next/navigation";
import {
  CopyDownload,
  FinaliseButton,
  MarkSentForm,
  ReopenButton,
  RfqDraftForm,
  StartRfqRevisionButton,
  UpdateScopeButton,
} from "@/components/rfq/forms";
import { CaptureCorrelatedReplyForm, RecordReplyForm } from "@/components/quote/forms";
import { Badge, Card, CardHeader, Callout, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getReplyState } from "@/server/quotes/service";
import { getRfqView } from "@/server/rfqs/service";
import { captureCorrelatedReplyAction } from "./quotes/actions";

export default async function RfqPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; packageId: string; rfqId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { projectId, packageId, rfqId } = await params;
  const search = await searchParams;
  const actor = await requireActor();
  const rev = typeof search.rev === "string" && /^\d{1,6}$/.test(search.rev) ? Number(search.rev) : undefined;
  const view = await getRfqView(actor, rfqId, rev).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (view.pkg.id !== packageId || view.pkg.project.id !== projectId) notFound();

  const route = { projectId, packageId, rfqId: view.id };
  const replies = view.isLatest ? await getReplyState(actor, view.id) : null;
  const packageHref = `/projects/${projectId}/packages/${packageId}`;
  const base = `${packageHref}/rfqs/${view.id}`;
  const r = view.revision;
  const draft = r.status === "draft";
  const finalised = draft && view.output !== null;
  const editing = draft && !finalised;
  const blockers = Object.values(view.blockers);
  const scopeMoved = view.latestReviewedPackageRevisionNo !== r.packageRevisionNo;
  const included = view.lines.filter((l) => l.included);
  const wording = view.output?.text ?? view.previewText;

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link href={`/projects/${projectId}`} className="hover:underline">
              {view.pkg.project.name}
            </Link>{" "}
            /{" "}
            <Link href={packageHref} className="hover:underline">
              {view.pkg.name}
            </Link>
          </>
        }
        title={`RFQ for ${view.supplier.name}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-sm">{view.reference}</span>
            <span>revision {r.revisionNo}</span>
            {r.status === "marked_sent" ? <Badge tone="success">Marked sent</Badge> : null}
            {r.status === "superseded" ? <Badge>Superseded</Badge> : null}
            {finalised ? <Badge tone="info">Ready to send</Badge> : null}
            {editing ? <Badge tone="warning">Draft</Badge> : null}
          </span>
        }
        actions={r.status === "marked_sent" && view.isLatest ? <StartRfqRevisionButton route={route} /> : null}
      />

      <div className="space-y-6">
        {!view.isLatest ? (
          <Callout tone="info" title={`You are viewing revision ${r.revisionNo}`}>
            It is kept exactly as it was.{" "}
            <Link href={base} className="font-medium underline">
              Go to the latest revision
            </Link>
            .
          </Callout>
        ) : view.revisions.length > 1 ? (
          <p className="text-sm text-slate-600">
            Earlier revisions:{" "}
            {view.revisions
              .filter((x) => x.revisionNo !== r.revisionNo)
              .map((x) => (
                <Link key={x.revisionNo} href={`${base}?rev=${x.revisionNo}`} className="mr-3 font-medium text-pier-700 underline">
                  rev {x.revisionNo} ({x.status === "marked_sent" ? "sent, current with supplier" : "superseded"})
                </Link>
              ))}
          </p>
        ) : null}

        {view.attestation ? (
          <Callout tone={r.status === "marked_sent" ? "success" : "info"} title="Marked as sent by the buyer">
            {view.attestation.attestedByName} recorded sending this to {view.attestation.recipientName} &lt;
            {view.attestation.recipientEmail}&gt; on {formatDateTime(view.attestation.statedSentAt)}. Pier did not send it and
            cannot confirm it was delivered.
          </Callout>
        ) : null}

        {scopeMoved && view.isLatest ? (
          <Callout tone="warning" title={`The package scope is now at revision ${view.latestReviewedPackageRevisionNo}`}>
            <p>
              This RFQ asks for revision {r.packageRevisionNo}.{" "}
              {editing
                ? "Update it to request the current scope. Lines that were removed from scope drop out, and delivery details you have not changed for this supplier follow the package. Save your draft first: unsaved changes below are discarded."
                : finalised
                  ? "Reopen it, then update it to the current scope."
                  : "Start a new revision to request the current scope; this one stays as sent."}
            </p>
            {editing ? (
              <div className="mt-3">
                <UpdateScopeButton route={route} view={view} />
              </div>
            ) : null}
          </Callout>
        ) : null}

        {editing ? (
          <Card>
            <CardHeader
              title="Draft"
              description={
                r.revisionNo > 1
                  ? `Changes here do not affect revision ${r.revisionNo - 1}, which stays as sent until you mark this one sent.`
                  : "Who it goes to, delivery details and which lines this supplier is asked for."
              }
            />
            <RfqDraftForm key={`${r.revisionNo}-${r.packageRevisionNo}`} route={route} view={view} />
          </Card>
        ) : null}

        <Card>
          <CardHeader
            title={editing ? "Preview" : "Exact wording"}
            description={
              editing
                ? "How the RFQ reads with the saved draft. Only this supplier's lines; no other suppliers, estimates or prices."
                : `${included.length} ${included.length === 1 ? "line" : "lines"} requested. This text is fixed${r.status === "draft" ? " until you reopen it" : ""}.`
            }
          />
          <div className="space-y-4 px-5 py-4">
            {editing && blockers.length > 0 ? (
              <Callout tone="warning" title="Not ready to finalise">
                <ul className="list-disc pl-5">
                  {blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </Callout>
            ) : null}
            {view.output ? (
              <CopyDownload rfqId={view.id} revisionNo={r.revisionNo} text={view.output.text} downloadHref={`${base}/download?rev=${r.revisionNo}`} />
            ) : null}
            {wording ? (
              <pre
                tabIndex={0}
                aria-label="RFQ text"
                className="max-h-[36rem] overflow-auto rounded-md border border-slate-200 bg-slate-50 p-4 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-slate-900"
              >
                {wording}
              </pre>
            ) : null}
            {editing ? (
              <div className="flex flex-wrap items-center gap-3">
                <FinaliseButton route={route} view={view} />
                <span className="text-sm text-slate-600">
                  Save any changes first. Finalising fixes this wording so you can copy or download it.
                </span>
              </div>
            ) : null}
            {finalised ? <ReopenButton route={route} view={view} /> : null}
          </div>
        </Card>

        {replies && replies.sentRevisionNo !== null ? (
          <Card>
            <CardHeader
              title="Supplier reply"
              description={`Manually record what ${view.supplier.name} replied to revision ${replies.sentRevisionNo}.`}
              actions={
                replies.status === "awaiting" ? (
                  <Badge>Awaiting reply to rev {replies.sentRevisionNo}</Badge>
                ) : replies.status === "received" ? (
                  replies.quotes.some((quote) => quote.isActive && quote.rfqRevisionNo === replies.sentRevisionNo)
                    ? <Badge tone="success">Quote reviewed</Badge>
                    : <Badge tone="info">Quote received</Badge>
                ) : (
                  <Badge tone="warning">{replies.status === "declined" ? "Declined" : "No bid"}</Badge>
                )
              }
            />
            {replies.quotes.length > 0 ? (
              <ul className="divide-y divide-slate-100 border-b border-slate-200">
                {replies.quotes.map((q) => (
                  <li key={q.id}>
                    <Link href={`${base}/quotes/${q.id}`} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3 hover:bg-slate-50">
                      <span className="text-sm">
                        <span className="font-medium text-ink">Quote revision {q.revisionNo}</span>
                        <span className="text-slate-500">
                          {q.supplierQuoteRef ? ` · ${q.supplierQuoteRef}` : ""} · answers RFQ rev {q.rfqRevisionNo} · recorded {formatDateTime(q.createdAt)}
                        </span>
                      </span>
                      <span className="flex items-center gap-2">
                        {q.rfqRevisionNo !== replies.sentRevisionNo ? <Badge>Earlier revision · history</Badge> : (
                          <>
                            {q.isActive ? <Badge tone="success">Reviewed · used for comparison</Badge> : null}
                            {q.status === "captured" ? <Badge tone="warning">Being entered</Badge> : null}
                            {q.status === "needs_review" ? <Badge tone="info">Needs review</Badge> : null}
                            {q.status === "superseded" ? <Badge>Superseded</Badge> : null}
                          </>
                        )}
                        <span aria-hidden className="text-slate-400">
                          →
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
            {replies.replies.length > 0 ? (
              <ul className="space-y-1 border-b border-slate-200 px-5 py-3 text-sm text-slate-700">
                {replies.replies.map((p) => (
                  <li key={p.id}>
                    {formatDateTime(p.statedRepliedAt)}: {p.status === "received" ? "sent a quote" : p.status === "declined" ? "declined to quote" : "no bid"}
                    {p.note ? ` — ${p.note}` : ""}{" "}
                    <span className="text-slate-500">
                      (to rev {p.rfqRevisionNo}, recorded by {p.recordedByName})
                    </span>{" "}
                    {p.answersSupersededRevision ? <Badge>Earlier revision · history</Badge> : null}
                    {p.status === "received" && p.retainedEvidence.length > 0 ? (
                      p.answersSupersededRevision ? (
                        <p className="mt-2 text-sm text-slate-500">This reply answers a superseded RFQ revision and cannot become a quote.</p>
                      ) : !replies.hasOpenQuote ? (
                        <CaptureCorrelatedReplyForm evidence={p.retainedEvidence} capture={captureCorrelatedReplyAction.bind(null, route, p.id)} />
                      ) : null
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            <RecordReplyForm key={replies.replies.length} route={route} hasEarlierQuote={replies.quotes.length > 0} openQuote={replies.hasOpenQuote} />
          </Card>
        ) : null}

        {finalised ? (
          <Card>
            <CardHeader
              title="Send it yourself, then mark it sent"
              description="Pier does not email suppliers. Copy or download the text, send it from your own email, then record that here."
            />
            <MarkSentForm route={route} view={view} />
          </Card>
        ) : null}
      </div>
    </>
  );
}
