import { randomUUID } from "node:crypto";
import Link from "next/link";
import { nativeNotFound as notFound } from "@/server/not-found";
import { ComparisonTables } from "@/components/comparison/tables";
import { RunBoundaryForm, RunChangeForm, RunRefresh } from "@/components/sourcing/forms";
import { ApprovalReceipt } from "@/components/sourcing/review-approval";
import { ReviewQueue } from "@/components/sourcing/review-queue";
import { Badge, Callout, Card, CardHeader, PageHeader } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { DELIVERY_BASES } from "@/server/packages/options";
import { getRunWorkspace } from "@/server/sourcing/workspace";
import { getSourcingReview } from "@/server/sourcing/review-queue";
import type { RunStatus } from "@/server/sourcing/service";
import { SCOPE_BLOCKER_KINDS, summarizeRequests } from "@/server/sourcing/request-progress";
import { REASON_TEXT } from "@/server/sourcing/trace";
import { approveQueueAction, approveRunAction, changeRunAction, reviewRunAction } from "../actions";

const STATUS: Record<RunStatus, [string, string]> = {
  planning: ["Planning the sourcing run", "Pier is validating scope, grouping lots and selecting qualified contacts. No approval or external contact yet."],
  needs_batch_approval: ["Waiting for your batch approval", "Review all recipients and exact requests below. Pier will queue only this frozen batch after approval."],
  dispatching: ["Pier is dispatching the approved batch", "Waiting on the synthetic mail adapter. Provider acceptance is not delivery confirmation."],
  awaiting_quotes: ["Waiting for supplier replies", "Pier ingests replies and compares offers automatically. A recommendation is issued when each lot has sufficient evidence or the quote deadline passes."],
  recommendation_ready: ["Recommendation ready", "Review the source-linked result below. This is internal advice, not a commitment."],
  blocked: ["This run needs attention", "Review the scoped exceptions below. Blocked scope has not been sent."],
  superseded: ["Replaced by a newer takeoff", "This run is retained for replay. Use the replacement run for current work."],
};
const SEND_PROBLEM_NEXT_STEP = "Pier does not resend automatically. For a failed or bounced request, check the supplier contact in the directory. For an uncertain one, confirm with the supplier whether it arrived before anything else is sent.";
const SCOPE_KINDS = new Set(SCOPE_BLOCKER_KINDS);
const SCOPE_NEXT_STEP = "This row was not sent to any supplier, so Pier cannot recommend a complete package. To source it, add a matching material category and supplier to the directory and upload it in a new takeoff.";
const HUMAN: Record<string, string> = { upload: "Upload takeoff", batch_approval: "Approve RFQ batch", recommendation_review: "Review recommendation", package_override: "Override package plan", revision_request: "Request revised run" };
const EVENT_TEXT: Record<string, string> = {
  batch_approved: "You approved the exact RFQ batch. Pier queued the approved requests.",
  dispatch_complete: "Pier finished dispatching the approved requests. See each request's outcome below.",
  "sourcing.recommendation_issued": "Pier issued a recommendation from the available quote evidence.",
};

export default async function RunPage({ params, searchParams }: { params: Promise<{ runId: string }>; searchParams: Promise<{ version?: string; review?: string; view?: string; approval?: string }> }) {
  const { runId } = await params;
  const { version, review, view, approval } = await searchParams;
  // This URL nonce changes only after a successful submission, never because
  // another tab or background job changed the data while the buyer was editing.
  const formKey = review ?? "initial";
  const permalink = `/sourcing/${runId}${review ? `?review=${encodeURIComponent(review)}` : ""}`;
  const actor = await requireActor();
  const data = await getRunWorkspace(actor, runId).catch((e) => { if (e instanceof AppError && e.code === "not_found") notFound(); throw e; });
  const { run, batch, messages, touchpoints, activeExceptions, resolvedExceptions, reviews } = data;
  const packageHref = `/projects/${run.project.id}/packages/${run.packageId}`;
  const recommendation = version ? run.recommendations.find((r) => String(r.versionNo) === version) : run.recommendations.at(-1);
  if (version && !recommendation) notFound();
  if (!version && view !== "details" && (["planning", "needs_batch_approval"].includes(run.status) || (run.status === "blocked" && !messages.length))) {
    const queue = await getSourcingReview(actor, runId);
    const { id, project, packageName, revisionNo, status, job } = queue.run;
    const lineLabels = Object.fromEntries(queue.run.lines.filter((line) => line.sourceRowNumber !== null)
      .map((line) => [line.id, `Takeoff row ${line.sourceRowNumber}: ${line.description ?? line.itemRef ?? "No description"}.`]));
    return <ReviewQueue key={id}
      run={{ id, project, packageName, revisionNo, status, job }}
      packageHref={packageHref}
      lots={queue.lots} scopeExceptions={queue.scopeExceptions} coverageWarnings={queue.coverageWarnings}
      initialLotNo={queue.initialLotNo} batch={queue.batch}
      linesInScope={queue.run.plan?.summary.linesInScope ?? queue.run.lines.filter((line) => line.selected).length}
      lineLabels={lineLabels} requestId={randomUUID()} action={approveQueueAction.bind(null, runId)} />;
  }
  const input = data.inputs.find((i) => i.id === recommendation?.id)?.input;
  const override = reviews.filter((r) => r.recommendation_id === recommendation?.id && r.kind === "package_override").at(-1);
  const currentVersion = recommendation?.id === run.recommendations.at(-1)?.id;
  const canChange = run.status === "recommendation_ready" && currentVersion;
  const plan = recommendation?.result.sourcingPlan;
  const chosen = new Set((override?.plan ?? plan?.best)?.offers.map((o) => o.rfqId));
  const offers = input?.offers.filter((o) => o.quote && plan?.offers.some((p) => p.rfqId === o.rfqId && !p.issues.length))
    .map((o) => ({ id: o.rfqId, checked: chosen.has(o.rfqId), label: `${o.supplierName} · ${o.rfqReference} · ${input.requested.filter((l) => o.askedIds.includes(l.id)).map((l) => `${l.description} (${l.quantity} ${l.unit})`).join(", ")}` }));
  const [statusTitle, statusText] = STATUS[run.status];
  const coverageWarnings = activeExceptions.filter((e) => e.kind === "thin_coverage").map((e) => ({ id: e.id, label: `Accept single-source coverage: ${e.message}` }));
  const scopeBlockers = activeExceptions.filter((e) => e.severity === "blocking" && SCOPE_KINDS.has(e.kind));
  const requests = summarizeRequests(messages);
  const afterApproval = run.status === "dispatching" || run.status === "awaiting_quotes";
  const scopeClosed = run.recommendations[0]?.triggerKind === "scope_replies_complete" && run.status === "recommendation_ready";
  const rankedPlan = !!run.recommendations.at(-1)?.result.sourcingPlan?.best;
  const blocked = (afterApproval || scopeClosed) && scopeBlockers.length > 0;
  const sendProblems = afterApproval || scopeClosed ? requests.sendProblems : [];
  const allReplied = afterApproval && requests.total > 0 && requests.replied === requests.total;
  const noneWaiting = afterApproval && requests.total > 0 && requests.waiting === 0;
  const title = blocked
    ? `${scopeBlockers.length} takeoff ${scopeBlockers.length === 1 ? "row cannot" : "rows cannot"} be sourced`
    : sendProblems.length ? `${sendProblems.length} approved ${sendProblems.length === 1 ? "request needs delivery attention" : "requests need delivery attention"}`
    : allReplied ? `All ${requests.total} approved suppliers have replied` : noneWaiting ? "No more supplier replies are expected" : statusTitle;
  const planTiming = `when it has enough comparable evidence, or by the quote deadline${run.job.responseDue ? ` (${run.job.responseDue})` : ""}`;
  const replyLine = `${requests.replied} of ${requests.total} approved suppliers have replied.${requests.waiting ? ` Waiting on ${requests.waiting}.` : ""}${requests.overdue ? ` ${requests.overdue} did not reply by the deadline.` : ""}`;
  const replyNeedsAttention = messages.some((message) => message.inbound_retry_pending);
  const autoRefresh = replyNeedsAttention || ["planning", "dispatching", "awaiting_quotes", "recommendation_ready"].includes(run.status) || (run.status === "needs_batch_approval" && !batch);
  const measuredTouchpoints = touchpoints.filter((touchpoint) => touchpoint.active_ms !== null);
  return <div className="space-y-6">
    <PageHeader title={run.project.name} eyebrow={<Link href="/sourcing" className="underline">Sourcing runs</Link>} description={`${run.project.jobReference} · ${run.packageName} · scope revision ${run.revisionNo}`}
      actions={batch?.status === "approved" && batch.mailbox_snapshot.provider === "synthetic" ? <ApprovalReceipt count={batch.items.length} initiallyOpen={approval === batch.id} /> : undefined} />
    <section aria-label="Run status"><Callout title={title} tone={run.status === "blocked" || blocked ? "warning" : "info"}>
      {blocked ? <>
        <ul className="list-disc space-y-1 pl-5">{scopeBlockers.map((e, i) => { const line = run.lines.find((l) => l.id === e.lineId); return <li key={i}>{line ? `Takeoff row ${line.sourceRowNumber}: ${line.description} — ${line.quantity} ${line.unit}. ` : ""}{e.message}</li>; })}</ul>
        <p className="mt-2">{SCOPE_NEXT_STEP} {scopeClosed
          ? rankedPlan
            ? "Pier issued a provisional result for the covered scope without waiting for the deadline."
            : "Pier issued a provisional gap report without waiting for the deadline. It does not include a ranked plan."
          : "Pier will compare the covered scope when it has enough comparable evidence, no more supplier replies are expected, or the quote deadline passes."}</p>
        <p className="mt-2">{replyLine}</p>
      </> : sendProblems.length || noneWaiting ? <>
        <p>{replyLine} Pier will issue a recommendation from the replies it has {planTiming}.</p>
      </> : <p>{statusText}</p>}
      {!!sendProblems.length && <>
        <ul className="mt-2 list-disc space-y-1 pl-5">{sendProblems.map(({ message: m, state }) => <li key={m.id}>{m.rfq_reference}: {state === "send_uncertain" ? "the send outcome is uncertain" : m.status === "bounced" || m.reply_status === "bounced" ? "the message bounced" : "the send failed"} ({m.recipient_email})</li>)}</ul>
        <p className="mt-2">{SEND_PROBLEM_NEXT_STEP}</p>
      </>}<p className="mt-2">{run.job.currency} · Need by {run.job.needBy} · Quotes due {run.job.responseDue ?? "not configured"} · {DELIVERY_BASES[run.job.deliveryBasis]} {run.job.deliveryLocation}</p>
      {replyNeedsAttention && <p className="mt-2">A supplier reply was received but needs processing attention. Pier is retrying; the recommendation uses only successfully processed evidence.</p>}
      <p className="mt-2">Synthetic mail only. No award, purchase order, negotiation or live send is available.</p>
      {autoRefresh && <RunRefresh />}
      {run.supersededBy && <Link className="underline" href={`/sourcing/${run.supersededBy}`}>Open replacement run</Link>}
    </Callout></section>

    <Card><CardHeader title="Exceptions needing attention" description="Only the affected scope needs intervention; other approved work continues." /><div className="space-y-3 px-5 py-4 text-sm">
      {!activeExceptions.length && <p>No exceptions currently need you.</p>}
      {activeExceptions.map((e, i) => { const line = run.lines.find((l) => l.id === e.lineId); return <div key={i} className="rounded border border-divider bg-warning-fill p-3"><Badge tone="warning">{e.severity}</Badge>{e.kind === "inbound_processing_failed" && <h3 className="mt-1 font-medium">Reply received, needs attention</h3>}<p className="mt-1">{e.message}</p>{line && <p>Takeoff row {line.sourceRowNumber}: {line.description} — {line.quantity} {line.unit}</p>}{e.kind === "inbound_processing_failed" ? <p className="mt-1 text-muted">Pier has this reply and will retry processing it automatically. Ask your team to investigate if this persists; do not repeat the approval or ask the supplier to resend.</p> : e.quoteReview ? <Link className="text-link underline" href={`${packageHref}/rfqs/${e.quoteReview.rfqId}`}>Review reply evidence and correct this quote</Link> : <p className="mt-1 text-muted">{["planning", "needs_batch_approval", "blocked"].includes(run.status) ? "Correct the source CSV or supplier directory, then upload the corrected takeoff with the same job reference before approval." : SCOPE_KINDS.has(e.kind) ? SCOPE_NEXT_STEP : "Review the missing evidence with your team; Pier will not invent a quote or send an unapproved follow-up."}</p>}</div>; })}
    </div></Card>

    {override?.plan && <Card><CardHeader title="Contractor package override" description={`Internal choice for recommendation version ${recommendation!.versionNo} only — not Pier's lowest-cost recommendation.`} />
      <section aria-label="Contractor package override" className="space-y-3 px-5 py-4 text-sm">
        <p>{override.display_name} · {override.occurred_at.toISOString()} · Reason: {override.reason}</p>
        <p><strong>Chosen landed cost: {override.plan.landedTotal} {input?.currency}</strong> · {override.plan.supplierCount} suppliers</p>
        <ul className="space-y-3">{override.plan.offers.map((o) => <li key={o.rfqId}>
          <h3 className="font-semibold">{o.supplierName}</h3>
          <Link className="underline" href={`${packageHref}/rfqs/${o.rfqId}/quotes/${o.quoteRevisionId}`}>Quote evidence</Link>
          <p>{o.landedTotal} {input?.currency} including this offer&apos;s fixed adjustments once.</p>
          <ul>{o.assignments.map(({ requested: l, quoteLine: q }) => <li key={l.id}>{l.description} — {l.quantity} {l.unit} · {q.sourceRef}</li>)}</ul>
        </li>)}</ul>
        <p>No supplier commitment or message was made. New recommendation versions do not inherit this choice.</p>
      </section>
    </Card>}

    {recommendation && input && <Card><CardHeader title={`Recommendation · version ${recommendation.versionNo}`} description={`Issued ${recommendation.createdAt.toISOString()} · ${recommendation.triggerKind.replaceAll("_", " ")}. Pinned evidence; later quotes create a new version.`} />
      {override && <p className="px-5 pt-3 text-sm font-semibold">Pier&apos;s original recommendation — retained unchanged beside your override.</p>}
      <p className="px-5 py-3 text-sm font-medium">Internal only — not an award or purchase order.</p>
      <nav aria-label="Recommendation versions" className="flex gap-3 px-5 pb-4 text-sm">{run.recommendations.map((r) => <Link className="text-link underline" key={r.id} href={`/sourcing/${runId}?version=${r.versionNo}`}>Version {r.versionNo}</Link>)}</nav>
      <ComparisonTables packageHref={packageHref} input={input} result={recommendation.result} />
      {currentVersion
        ? <RunBoundaryForm key={formKey} action={reviewRunAction.bind(null, runId)} requestId={randomUUID()} recommendationId={recommendation.id} />
        : <p className="px-5 py-4 text-sm">This is recommendation history. <Link className="font-medium text-link underline" href={`/sourcing/${runId}`}>Open the current version</Link> to finish your review.</p>}
    </Card>}

    {recommendation && canChange && <>
      <Card><CardHeader title="Override package plan" description="Record a reasoned, internal choice from existing complete offers. Pier's original recommendation stays visible." />
        {!plan?.best && <p className="px-5 pt-3 text-sm">{offers?.length ? "Pier could not rank a complete plan. You can choose a compatible complete set below; eligibility, terms and need-by constraints still apply." : "No valid offers are currently available. You can request a revised run below."}</p>}
        <RunChangeForm key={formKey} permalink={`${permalink}${review ? "&" : "?"}form=package_override`} enabled={!!offers?.length} action={changeRunAction.bind(null, runId, "package_override")} requestId={randomUUID()} recommendationId={recommendation.id} expectedOverrideVersion={override?.review_no ?? 0} offers={offers ?? []} />
      </Card>
      <Card><CardHeader title="Request a revised run" description="Record what needs reconsidering. This request does not start a new run or authorize messages." />
        <RunChangeForm key={formKey} permalink={`${permalink}${review ? "&" : "?"}form=revision_request`} action={changeRunAction.bind(null, runId, "revision_request")} requestId={randomUUID()} recommendationId={recommendation.id} expectedOverrideVersion={0} />
      </Card>
    </>}

    <Card><CardHeader title="What Pier has done" /><ol className="space-y-3 px-5 py-4 text-sm">{run.events.map((e, i) => <li key={i}><time className="text-xs text-muted">{e.occurredAt.toISOString()}</time><p>{e.actor}: {EVENT_TEXT[e.reason] ?? e.reason}</p></li>)}</ol>
      {!!messages.length && <div className="border-t border-divider px-5 py-4"><h3 className="font-medium">Approved requests</h3><ul className="mt-2 space-y-2 text-sm">{messages.map((m) => <li key={m.id}>{m.rfq_reference} · {m.recipient_email} — {m.status.replaceAll("_", " ")}{m.inbound_retry_pending ? " · reply received, needs attention" : m.reply_status && m.status !== "queued" && m.status !== "sending" ? ` · ${m.reply_status.replaceAll("_", " ")}` : ""}{m.last_error && <p className="text-fg">{m.last_error} — no blind retry; needs operator investigation.</p>}</li>)}</ul><p className="mt-2 text-xs text-muted">Provider accepted means accepted by the adapter, not confirmed delivery.</p></div>}
      {run.jobs.some((j) => j.status === "failed") && <Callout tone="warning">Background work failed. An operator must investigate; this run is not complete.</Callout>}
    </Card>

    {!!resolvedExceptions.length && <Card><CardHeader title="Resolved exception history" description="Past deadline misses, not outstanding supplier replies. Recommendation versions retain their original evidence." /><ul className="space-y-3 px-5 py-4 text-sm">{resolvedExceptions.map((e) => <li key={e.id} className="rounded border border-divider bg-hover p-3"><Badge tone="success">Resolved</Badge><p className="mt-1">{e.message}</p><p>{e.resolution}</p><time className="text-xs text-muted">Deadline event recorded {e.recordedAt.toISOString()}</time></li>)}</ul></Card>}

    {run.plan && <Card><CardHeader title="Scope and supplier selection" description={`${run.plan.summary.linesInLots} lines in ${run.plan.summary.lots} lots. Unknown or blocked lines remain exceptions.`} /><div className="space-y-3 px-5 py-4 text-sm">{run.plan.lots.map((lot) => <details key={lot.lotNo}><summary className="cursor-pointer font-medium">{lot.categoryName} · {lot.coverage} · {lot.invitedCount} invited</summary><ul className="mt-2 space-y-2">{lot.candidates.map((c) => <li key={c.supplierId}>{c.supplierName}: {c.decision.replaceAll("_", " ")} — {c.reasons.map((r) => REASON_TEXT[r]).join("; ")}</li>)}</ul></details>)}</div></Card>}

    {batch && <Card><CardHeader title={batch.status === "draft" ? "One batch approval" : "Approved batch"} description={`Version ${batch.batch_version} · From ${batch.mailbox_snapshot.address} · synthetic adapter. Each recipient sees only its own request.`} />
      <div className="space-y-4 px-5 py-4">{batch.items.map((item) => <details key={item.contact_email} open={batch.status === "draft"}><summary className="cursor-pointer text-sm font-medium">{item.contact_name} &lt;{item.contact_email}&gt;</summary><h3 className="mt-2 text-sm font-semibold">{item.subject}</h3><pre className="mt-2 whitespace-pre-wrap break-words rounded bg-hover p-3 text-xs">{item.body_text}</pre></details>)}</div>
      {batch.status === "draft" && run.status === "needs_batch_approval" && batch.mailbox_snapshot.provider === "synthetic" && <RunBoundaryForm action={approveRunAction.bind(null, runId)} requestId={randomUUID()} batch={{ id: batch.id, hash: batch.batch_sha256 }} warnings={coverageWarnings} />}
    </Card>}

    {!!reviews.length && <Card><CardHeader title="Contractor decision and request history" description="Immutable, internal records tied to their recommendation version. Nothing here authorizes supplier contact." />
      <ol className="space-y-3 px-5 py-4 text-sm">{reviews.map((r) => <li key={r.id}>
        <strong>{r.kind === "package_override" ? "Package override saved" : "Revised-run request recorded — no new run started"}</strong>
        <p>Recommendation version {run.recommendations.find((v) => v.id === r.recommendation_id)?.versionNo} · {r.display_name} · {r.occurred_at.toISOString()}</p>
        <p>Reason: {r.reason}</p>
      </li>)}</ol>
    </Card>}

    <Card><CardHeader title="Human replay" description="Client-measured focused, visible time; idle periods beyond 30 seconds and background waiting are excluded. Synthetic timing is not a savings claim." actions={<a className="text-sm text-link underline" href={`/sourcing/${runId}/replay`}>Download replay</a>} /><div className="space-y-2 px-5 py-4 text-sm">
      <p>{touchpoints.length} human touchpoints · {measuredTouchpoints.length ? <>{Math.round(measuredTouchpoints.reduce((sum, t) => sum + t.active_ms!, 0) / 1000)} seconds measured hands-on time{measuredTouchpoints.length < touchpoints.length ? " (partial: total hands-on time is unknown)" : ""}</> : "total hands-on time not measured"}.</p>
      <ol className="space-y-2">{touchpoints.map((t, i) => <li key={i}>{HUMAN[t.kind]} · {t.display_name} · {t.active_ms === null ? "time not measured (JavaScript unavailable)" : `${(t.active_ms / 1000).toFixed(1)} seconds`} · {t.occurred_at.toISOString()}</li>)}</ol>
    </div></Card>
  </div>;
}
