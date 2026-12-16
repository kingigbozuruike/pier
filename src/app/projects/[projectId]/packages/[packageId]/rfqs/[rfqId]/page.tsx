import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowDown, ArrowRight } from "lucide-react";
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
import { Badge, Card, CardHeader, Callout, EmptyState, PageHeader, formatDateTime, type Tone } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getReplyState } from "@/server/quotes/service";
import { getRfqView } from "@/server/rfqs/service";
import { captureCorrelatedReplyAction } from "./quotes/actions";

const REPLY_STATUS = {
  awaiting: { label: "Awaiting reply", tone: "neutral" },
  received: { label: "Quote received", tone: "success" },
  declined: { label: "Declined", tone: "warning" },
  no_bid: { label: "No bid", tone: "warning" },
} satisfies Record<string, { label: string; tone: Tone }>;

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
  const draftContact = view.contacts.find((contact) => contact.id === r.contactId);
  const recipient = view.output
    ? { name: view.output.recipientName, email: view.output.recipientEmail }
    : draftContact;
  const nextStep = editing ? (blockers.length > 0 ? 0 : 1) : finalised ? 2 : -1;

  return (
    <div>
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
            <span>RFQ revision {r.revisionNo}</span>
            {r.status === "marked_sent" ? <Badge tone="success">Marked sent</Badge> : null}
            {r.status === "superseded" ? <Badge>Superseded</Badge> : null}
            {finalised ? <Badge tone="info">Ready to send</Badge> : null}
            {editing ? <Badge tone="warning">Draft</Badge> : null}
          </span>
        }
        actions={
          (replies && replies.sentRevisionNo !== null) || (r.status === "marked_sent" && view.isLatest) ? (
            <div className="flex flex-wrap items-start gap-2">
              {replies && replies.sentRevisionNo !== null ? (
                <a href="#supplier-replies" className="btn btn-secondary">
                  Supplier replies <ArrowDown aria-hidden="true" className="size-4" />
                </a>
              ) : null}
              {r.status === "marked_sent" && view.isLatest ? <StartRfqRevisionButton route={route} /> : null}
            </div>
          ) : null
        }
      />

      <div className="@container space-y-5">
        <dl className="grid gap-x-6 gap-y-3 rounded-xl border border-divider bg-panel px-4 py-4 sm:grid-cols-[1fr_1.5fr_auto] sm:px-5">
          <div className="min-w-0">
            <dt className="text-xs font-semibold text-muted">Supplier</dt>
            <dd className="mt-1 text-sm font-medium wrap-break-word text-fg">{view.supplier.name}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs font-semibold text-muted">Named recipient</dt>
            <dd className="mt-1 text-sm wrap-break-word text-fg">
              {recipient ? (
                <>
                  <span className="font-medium">{recipient.name}</span>
                  <span className="block text-muted">{recipient.email}</span>
                </>
              ) : "Not selected"}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold text-muted">Reviewed scope</dt>
            <dd className="mt-1 text-sm font-medium text-fg">Revision {r.packageRevisionNo}</dd>
          </div>
        </dl>

        {!view.isLatest ? (
          <Callout tone="info" title={`You are viewing revision ${r.revisionNo}`}>
            It is kept exactly as it was.{" "}
            <Link href={base} className="font-medium underline">
              Go to the latest revision
            </Link>
            .
          </Callout>
        ) : view.revisions.length > 1 ? (
          <nav aria-label="Earlier RFQ revisions" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
            <span className="font-medium">Earlier revisions</span>
            {view.revisions
              .filter((x) => x.revisionNo !== r.revisionNo)
              .map((x) => (
                <Link key={x.revisionNo} href={`${base}?rev=${x.revisionNo}`} className="rounded font-medium text-fg underline underline-offset-4">
                  rev {x.revisionNo} ({x.status === "marked_sent" ? "sent, current with supplier" : "superseded"})
                </Link>
              ))}
          </nav>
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

        {draft ? (
          <ol aria-label="RFQ workflow" className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-divider bg-divider sm:grid-cols-4">
            {["Save draft", "Finalise wording", "Copy / download", "Mark as sent"].map((step, index) => (
              <li
                key={step}
                aria-current={index === nextStep ? "step" : undefined}
                className={`flex min-w-0 items-center gap-2 px-3 py-2.5 text-xs font-medium ${index === nextStep ? "bg-info-fill text-info" : "bg-panel text-muted"}`}
              >
                <span className="grid size-5 shrink-0 place-items-center rounded-full border border-current font-mono text-xs">{index + 1}</span>
                {step}
              </li>
            ))}
          </ol>
        ) : null}

        <div className={`grid items-start gap-4 ${draft ? "@min-[850px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]" : ""}`}>
          {editing ? (
            <Card className="min-w-0">
              <CardHeader
                title="1 · Draft request"
                description={
                  r.revisionNo > 1
                    ? `Changes here do not affect revision ${r.revisionNo - 1}, which stays as sent until you mark this one sent.`
                    : "Who it goes to, delivery details and which lines this supplier is asked for."
                }
              />
              <RfqDraftForm key={`${r.revisionNo}-${r.packageRevisionNo}`} route={route} view={view} />
            </Card>
          ) : null}

          <Card className="min-w-0">
            <CardHeader
              title={editing ? "2 · Saved preview" : "Exact wording"}
              description={
                editing
                  ? "How the RFQ reads with the saved draft. Only this supplier's lines; no other suppliers, estimates or prices."
                  : `${included.length} ${included.length === 1 ? "line" : "lines"} requested. This text is fixed${r.status === "draft" ? " until you reopen it" : ""}.`
              }
            />
            <div className="space-y-4 px-4 py-4 sm:px-5">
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
                <div className="space-y-2">
                  {finalised ? <h3 className="text-sm font-semibold text-fg">3 · Copy or download</h3> : null}
                  <CopyDownload rfqId={view.id} revisionNo={r.revisionNo} text={view.output.text} downloadHref={`${base}/download?rev=${r.revisionNo}`} />
                </div>
              ) : null}
              {wording ? (
                <pre
                  tabIndex={0}
                  aria-label="RFQ text"
                  className="max-h-[36rem] overflow-auto rounded-lg border border-divider bg-canvas p-3 font-mono text-[13px] leading-relaxed wrap-anywhere whitespace-pre-wrap text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus sm:p-4"
                >
                  {wording}
                </pre>
              ) : null}
              {editing ? (
                <div className="space-y-2 border-t border-divider pt-4">
                  <FinaliseButton route={route} view={view} />
                  <p className="text-sm text-muted">
                    Save any changes first. Finalising fixes this wording so you can copy or download it.
                  </p>
                </div>
              ) : null}
              {finalised ? <ReopenButton route={route} view={view} /> : null}
            </div>
          </Card>

          {finalised ? (
            <Card className="min-w-0">
              <CardHeader
                title="4 · Send externally and record it"
                description="Send the exact wording from your own email, then record it here. Pier does not email suppliers or confirm delivery."
              />
              <MarkSentForm route={route} view={view} />
            </Card>
          ) : null}
        </div>

        {replies && replies.sentRevisionNo !== null ? (
          <div id="supplier-replies" tabIndex={-1} className="scroll-mt-16">
            <Card className="min-w-0">
              <CardHeader
                title="Supplier replies"
                description={
                  <>
                    Replies are recorded against{" "}
                    <Link href={`${base}?rev=${replies.sentRevisionNo}`} className="font-medium text-fg underline underline-offset-4">
                      RFQ revision {replies.sentRevisionNo}
                    </Link>
                    . Pier does not read your mailbox.
                  </>
                }
                actions={<Badge tone={REPLY_STATUS[replies.status].tone}>
                  {replies.status === "awaiting" ? `Awaiting reply to rev ${replies.sentRevisionNo}` :
                    replies.status === "received" && replies.quotes.some((quote) => quote.isActive && quote.rfqRevisionNo === replies.sentRevisionNo)
                      ? "Quote reviewed" : REPLY_STATUS[replies.status].label}
                </Badge>}
              />
              <div className="grid @min-[850px]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
                <div className="min-w-0 border-b border-divider @min-[850px]:border-r @min-[850px]:border-b-0">
                  <h3 className="px-4 pt-4 text-sm font-semibold text-fg">Reply history</h3>
                  {replies.replies.length > 0 ? (
                    <ul className="divide-y divide-divider px-4 py-1">
                      {replies.replies.map((reply) => (
                        <li key={reply.id} className="space-y-1 py-3 text-sm">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <Badge tone={REPLY_STATUS[reply.status].tone}>{REPLY_STATUS[reply.status].label}</Badge>
                            <time dateTime={reply.statedRepliedAt.toISOString()} className="text-xs text-muted">{formatDateTime(reply.statedRepliedAt)}</time>
                          </div>
                          {reply.note ? <p className="wrap-anywhere text-fg">{reply.note}</p> : null}
                          {reply.answersSupersededRevision ? <Badge>Earlier revision · history</Badge> : null}
                          {reply.status === "received" && reply.retainedEvidence.length > 0 ? (
                            reply.answersSupersededRevision ? (
                              <p className="text-muted">This reply answers a superseded RFQ revision and cannot become a quote.</p>
                            ) : !replies.hasOpenQuote ? (
                              <CaptureCorrelatedReplyForm evidence={reply.retainedEvidence} capture={captureCorrelatedReplyAction.bind(null, route, reply.id)} />
                            ) : null
                          ) : null}
                          <p className="text-xs text-muted">
                            <Link href={`${base}?rev=${reply.rfqRevisionNo}`} className="underline underline-offset-4">RFQ rev {reply.rfqRevisionNo}</Link>
                            {" · Recorded by "}{reply.recordedByName}
                          </p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <EmptyState title="No replies recorded">When the supplier responds, record the outcome here.</EmptyState>
                  )}
                  {replies.quotes.length > 0 ? (
                    <div className="border-t border-divider">
                      <h3 className="px-4 pt-4 pb-1 text-sm font-semibold text-fg">Quotes and evidence</h3>
                      <ul className="divide-y divide-divider">
                        {replies.quotes.map((q) => (
                          <li key={q.id}>
                            <Link href={`${base}/quotes/${q.id}`} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-hover focus-visible:outline-offset-[-2px]">
                              <span className="min-w-0 space-y-1 text-sm">
                                <span className="block font-medium wrap-anywhere text-fg">Quote revision {q.revisionNo}{q.supplierQuoteRef ? ` · ${q.supplierQuoteRef}` : ""}</span>
                                <span className="block text-xs text-muted">Answers RFQ rev {q.rfqRevisionNo} · recorded {formatDateTime(q.createdAt)}</span>
                                {q.rfqRevisionNo !== replies.sentRevisionNo ? <Badge>Earlier revision · history</Badge> :
                                  q.isActive ? <Badge tone="success">Reviewed · used for comparison</Badge> : null}
                                {q.status === "captured" ? <Badge tone="warning">Being entered</Badge> : null}
                                {q.status === "needs_review" ? <Badge tone="info">Needs review</Badge> : null}
                                {q.status === "superseded" ? <Badge>Superseded</Badge> : null}
                              </span>
                              <ArrowRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
                <RecordReplyForm key={replies.replies.length} route={route} hasEarlierQuote={replies.quotes.length > 0} openQuote={replies.hasOpenQuote} />
              </div>
            </Card>
          </div>
        ) : null}
      </div>
    </div>
  );
}
