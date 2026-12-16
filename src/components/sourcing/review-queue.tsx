"use client";

import { ArrowRight, Cable, CalendarDays, CheckCircle2, ChevronRight, ClipboardList, FlaskConical, Lightbulb, MapPin, Package, Plug, Search, ShieldCheck, TriangleAlert, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import type { ActionState } from "@/server/action-state";
import type { QueueBatch, QueueCandidate, QueueException, SourcingReview } from "@/server/sourcing/review-queue";
import { REASON_TEXT } from "@/server/sourcing/trace";
import { Callout, EmptyState } from "../ui";
import { RunRefresh } from "./forms";
import { ReviewApproval } from "./review-approval";
import { ReviewDialog } from "./review-dialog";

type QueueRun = Pick<SourcingReview["run"], "id" | "project" | "packageName" | "revisionNo" | "status" | "job">;
type QueueProps = Pick<SourcingReview, "lots" | "scopeExceptions" | "coverageWarnings" | "initialLotNo" | "batch"> & {
  run: QueueRun;
  linesInScope: number;
  lineLabels: Record<string, string>;
  packageHref: string;
  requestId: string;
  action: (state: ActionState, data: FormData) => Promise<ActionState>;
};

const GROUPS = [
  { key: "invited", label: "Proposed" },
  { key: "eligible_not_invited", label: "Eligible, not invited" },
  { key: "excluded", label: "Excluded" },
] as const;
const SHORT_REASON: Partial<Record<keyof typeof REASON_TEXT, string>> = {
  contractor_do_not_use: "Do not use",
  cannot_supply_lines: "Cannot supply all lines",
  outside_service_area: "Outside service area",
  service_area_unknown: "Service area unknown",
  no_active_contact: "No active contact",
  rfq_contact_not_designated: "RFQ contact not designated",
  no_delivery_postal_code: "No delivery ZIP",
};
const LOT_ICONS: Record<string, typeof Package> = {
  lighting: Lightbulb,
  wire: Cable,
  devices: Plug,
};
const evidenceLabel = (candidate: QueueCandidate) => candidate.reasons[0]
  ? SHORT_REASON[candidate.reasons[0]] ?? REASON_TEXT[candidate.reasons[0]]
  : "Not eligible";
const focusId = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

function CandidateEvidence({ candidate, onClose }: { candidate: QueueCandidate; onClose: () => void }) {
  const contact = candidate.plannedContact;
  return <ReviewDialog title={candidate.supplierName} onClose={onClose}>
    <div className="space-y-4 p-5 text-sm">
      <p className="font-medium">{GROUPS.find((group) => group.key === candidate.decision)?.label}</p>
      <dl className="space-y-3 rounded-lg border border-divider bg-rail p-3">
        <div><dt className="font-semibold">Service ZIP prefixes as planned</dt>
          <dd className="text-muted">{candidate.servicePostalPrefixes.join(", ") || "None recorded"}</dd></div>
        <div><dt className="font-semibold">{candidate.decision === "excluded" ? "Directory contact as planned (not an RFQ recipient)" : "RFQ contact as planned"}</dt>
          <dd className="break-all text-muted">{contact ? `${contact.name} <${contact.email}>` : "None designated"}</dd></div>
      </dl>
      <section aria-label="Routing evidence">
        <h3 className="font-semibold">Why Pier routed it this way</h3>
        <ul className="mt-2 list-disc space-y-1 pl-5">{candidate.reasons.map((reason) => <li key={reason}>{REASON_TEXT[reason]}</li>)}</ul>
        {candidate.detail.doNotUseReason && <p className="mt-2"><strong>Do not use:</strong> {candidate.detail.doNotUseReason}</p>}
        {candidate.preference?.preference === "preferred" && <p className="mt-2"><strong>Preferred:</strong> {candidate.preference.reason}</p>}
      </section>
      <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
    </div>
  </ReviewDialog>;
}

export function ReviewQueue({ run, linesInScope, lineLabels, packageHref, lots, scopeExceptions, coverageWarnings, initialLotNo, batch, requestId, action }: QueueProps) {
  const router = useRouter();
  const [selected, setSelected] = useState(initialLotNo);
  const [accepted, setAccepted] = useState<Set<string>>(() => new Set());
  const [evidence, setEvidence] = useState<QueueCandidate | null>(null);
  const [reviewBatch, setReviewBatch] = useState<QueueBatch | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [rules, setRules] = useState(false);
  const [reloading, reload] = useTransition();
  const trigger = useRef<HTMLElement | null>(null);
  const lot = lots.find((item) => item.lotNo === selected) ?? lots.find((item) => item.lotNo === initialLotNo);
  const draft = run.status === "needs_batch_approval" && batch?.status === "draft" && batch.mailbox.provider === "synthetic" ? batch : null;
  const gaps = [...scopeExceptions, ...lots.flatMap((item) => item.exceptions)].filter((item) =>
    item.severity === "blocking" && ["no_eligible_supplier", "unclassified_line", "ambiguous_category", "incomplete_line"].includes(item.kind));

  const beginDialog = (target: HTMLElement) => { trigger.current = target; };
  const restoreFocus = () => requestAnimationFrame(() => {
    const target = trigger.current;
    if (target?.isConnected) target.focus();
    else document.getElementById("review-suppliers-heading")?.focus();
  });
  const closeBatch = () => { setReviewOpen(false); restoreFocus(); };
  const toggleAcceptance = (warningId: string) => setAccepted((previous) => {
    const next = new Set(previous);
    if (next.has(warningId)) next.delete(warningId);
    else next.add(warningId);
    return next;
  });

  function decision(exception: QueueException) {
    const isThin = exception.kind === "thin_coverage";
    const isAccepted = isThin && accepted.has(exception.id);
    const heading = isAccepted ? "Single source accepted" : isThin ? "Thin supplier coverage" : exception.severity === "blocking" ? "Blocked scope" : "Review warning";
    const Icon = isAccepted ? CheckCircle2 : TriangleAlert;
    const lineLabel = exception.lineId ? lineLabels[exception.lineId] : null;
    return <section key={exception.id} id={`decision-${exception.id}`} tabIndex={-1}
      aria-label={heading}
      className={`flex flex-wrap items-center gap-3 rounded-lg p-4 ${isAccepted ? "bg-success-fill text-success" : "bg-warning-fill text-warning"}`}
    >
      <div className="min-w-0 flex-1 basis-60">
        <h3 className="flex gap-2 font-semibold"><Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />{heading}</h3>
        <p className="mt-1 text-sm">{lineLabel && <>{lineLabel} </>}{exception.message}</p>
        {isThin && !isAccepted && <Link href="/suppliers" className="mt-2 inline-flex min-h-6 items-center gap-1.5 text-sm font-medium underline">Check the supplier directory <ArrowRight className="size-4" aria-hidden="true" /></Link>}
        {!isThin && exception.severity === "blocking" && <p className="mt-2 flex flex-wrap gap-x-4 text-sm">
          <Link href="/suppliers" className="underline">Open Suppliers</Link>
          <Link href="/sourcing" className="underline">Upload a corrected takeoff</Link>
        </p>}
      </div>
      {isThin && <button type="button" className={`btn ${isAccepted ? "btn-secondary" : "btn-primary"} w-full sm:w-auto`} onClick={() => toggleAcceptance(exception.id)}>
        {isAccepted ? "Undo" : "Accept one supplier"}
      </button>}
    </section>;
  }

  return <>
    <noscript>
      <style>{".sourcing-review-queue { display: none }"}</style>
      <Callout title="Review suppliers">
        Interactive review needs JavaScript. <Link href={`/sourcing/${run.id}?view=details`} className="underline">Open the basic sourcing view</Link>.
      </Callout>
    </noscript>
    <div className="sourcing-review-queue space-y-5">
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0 space-y-2">
        <nav aria-label="Sourcing breadcrumb" className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
          <Link href="/sourcing" className="underline">Sourcing runs</Link>
          <ChevronRight className="size-3" aria-hidden="true" />
          <Link href={packageHref} className="max-w-full break-words underline">{run.project.name} · {run.packageName}</Link>
          <span className="rounded bg-rail px-1.5 py-0.5 tabular-nums">Rev {run.revisionNo}</span>
        </nav>
        <h1 id="review-suppliers-heading" tabIndex={-1} className="text-2xl font-semibold tracking-tight sm:text-3xl">Review suppliers</h1>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
          {run.job.deliveryLocation && <span className="inline-flex gap-1.5"><MapPin className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {run.job.deliveryLocation}{run.job.deliveryPostalCode ? ` ${run.job.deliveryPostalCode}` : ""}</span>}
          <span className="inline-flex items-center gap-1.5"><CalendarDays className="size-4" aria-hidden="true" />Need by {run.job.needBy}</span>
          <span className="inline-flex items-center gap-1.5"><ClipboardList className="size-4" aria-hidden="true" />{linesInScope} {linesInScope === 1 ? "line" : "lines"}</span>
        </div>
      </div>
      {run.status !== "planning" && <div className="flex flex-wrap items-center gap-2">
        <Link href="/suppliers" className="btn btn-secondary" aria-label="Open supplier directory"><Search className="size-4" aria-hidden="true" /><span className="hidden min-[480px]:inline">Suppliers</span></Link>
        {draft && <button type="button" className="btn btn-primary" aria-haspopup="dialog" aria-disabled={reloading} onClick={(event) => {
          if (!reloading) { beginDialog(event.currentTarget); setReviewBatch(draft); setReviewOpen(true); }
        }}>
          Review {draft.items.length} {draft.items.length === 1 ? "RFQ" : "RFQs"} <ArrowRight className="size-4" aria-hidden="true" />
        </button>}
      </div>}
    </div>

    {reloading && <p role="status" className="text-sm text-muted">Reloading the current batch…</p>}

    {run.status === "planning" ? <>
      <p role="status" className="font-medium">Planning suppliers for {linesInScope} {linesInScope === 1 ? "line" : "lines"}…</p>
      <div aria-busy="true" className="card min-h-64 space-y-4 p-5 motion-safe:animate-pulse">
        <div className="h-5 w-1/3 rounded bg-rail" />
        <div className="h-16 rounded bg-rail" />
        <div className="h-24 rounded bg-rail" />
      </div>
      <RunRefresh />
    </> : <>
      {run.status === "needs_batch_approval" && !draft && <>
        <Callout role="status" title="Preparing the exact batch">Review will be available once Pier prepares the synthetic requests.</Callout>
        <RunRefresh />
      </>}
      {run.status === "blocked" && <div className="card">
        <EmptyState title={scopeExceptions.some((e) => e.kind === "planning_failed") ? "Planning needs attention" : "No supplier requests to review"}>
          {lots.length ? "No supplier can cover the scoped lots yet." : "Pier did not find a sourceable lot for this takeoff."}{" "}
          Check the exceptions below, or <Link href="/suppliers" className="text-link underline">open Suppliers</Link>.
        </EmptyState>
      </div>}
      {lot && <div className="grid min-w-0 gap-4 min-[901px]:grid-cols-[210px_minmax(0,1fr)] min-[1081px]:grid-cols-[252px_minmax(0,1fr)]">
        <aside aria-label="Package lots" className="min-w-0 space-y-3">
          <p className="px-2 text-xs font-semibold tracking-widest text-muted uppercase">Package lots</p>
          <div className="grid grid-cols-3 gap-1.5 min-[901px]:grid-cols-1">{lots.map((item) => {
            const Icon = LOT_ICONS[item.categoryCode.split(".").at(-1) ?? ""] ?? Package;
            const openIssue = item.exceptions.some((e) => !accepted.has(e.id));
            const status = item.state === "blocked" ? "Blocked" : openIssue ? "Review gap" : `${item.invitedCount} proposed`;
            const StatusIcon = openIssue ? TriangleAlert : CheckCircle2;
            return <button key={item.lotNo} type="button" aria-pressed={item.lotNo === lot.lotNo} onClick={() => setSelected(item.lotNo)}
              className={`flex min-h-11 min-w-0 items-center gap-2 rounded-lg border px-1.5 py-2 text-center text-xs hover:bg-hover min-[701px]:px-3 min-[701px]:text-left min-[701px]:text-sm ${item.lotNo === lot.lotNo ? "border-divider bg-[var(--pier-current)]" : "border-divider bg-panel min-[901px]:border-transparent min-[901px]:bg-transparent"}`}>
              <span className="hidden rounded-md border border-divider bg-panel p-2 text-info min-[701px]:block"><Icon className="size-4" aria-hidden="true" /></span>
              <span className="min-w-0 flex-1">
                <span className="block break-words font-semibold">{item.categoryName}</span>
                <span className={`block text-xs ${openIssue ? "text-warning" : "text-muted"}`}>{status}</span>
              </span>
              <StatusIcon className={`hidden size-4 shrink-0 min-[701px]:block ${openIssue ? "text-warning" : "text-success"}`} aria-hidden="true" />
            </button>;
          })}</div>
          <div className="hidden border-t border-divider px-2 pt-4 text-sm text-muted min-[901px]:block">
            <p className="flex items-center gap-2 font-semibold"><ShieldCheck className="size-4" aria-hidden="true" />Directory rules</p>
            <p className="mt-2">Suppliers must cover every line and serve the site unless pickup applies.</p>
            <button type="button" className="mt-2 min-h-8 font-medium text-link underline" aria-haspopup="dialog"
              onClick={(event) => { beginDialog(event.currentTarget); setRules(true); }}>How routing works</button>
          </div>
        </aside>
        <section className="card min-w-0 space-y-4 p-4 sm:p-5" aria-label={`${lot.categoryName} supplier review`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-semibold tracking-tight">{lot.categoryName}</h2>
            <p className="text-sm text-muted">{lot.invitedCount} proposed · {lot.candidates.length} considered</p>
          </div>
          <div className="flex gap-4 rounded-lg bg-info-fill p-4">
            <span className="hidden self-center rounded-lg border border-divider bg-panel p-4 text-info min-[701px]:block"><ClipboardList className="size-8" aria-hidden="true" /></span>
            <div className="min-w-0 flex-1 space-y-2">
              <h3 className="text-xs font-semibold tracking-widest text-info uppercase">Takeoff · Rev {run.revisionNo}</h3>
              <ul className="space-y-1.5 text-sm">{lot.lines.map((line) => <li key={line.id} className="flex items-start justify-between gap-3">
                <span className="min-w-0 break-words"><span className="mr-2 text-muted max-[380px]:hidden">{line.itemRef}</span>{line.description}</span>
                <strong className="shrink-0">{line.quantity} {line.unit}</strong>
              </li>)}</ul>
            </div>
          </div>
          {lot.exceptions.length > 0 ? lot.exceptions.map(decision) : <Callout title="No action needed" tone="success">These suppliers meet the routing rules for this lot.</Callout>}
          {GROUPS.map((group) => {
            const candidates = lot.candidates.filter((candidate) => candidate.decision === group.key);
            if (!candidates.length && group.key !== "invited") return null;
            return <section key={group.key} className="space-y-1" aria-label={group.label}>
              <h3 className="text-sm font-semibold">{group.label} · {candidates.length}</h3>
              {!candidates.length && <p className="text-sm text-muted">None</p>}
              <ul className="divide-y divide-divider">{candidates.map((candidate) => {
                const excluded = candidate.decision === "excluded";
                const initials = candidate.supplierName.split(/\s+/).slice(0, 2).map((word) => word[0]).join("").toUpperCase();
                return <li key={candidate.supplierId} className="grid min-w-0 items-center gap-x-3 gap-y-1 py-2 min-[701px]:grid-cols-[minmax(0,1fr)_auto]">
                  <div className="flex min-w-0 items-center gap-3">
                    <span aria-hidden="true" className={`hidden size-9 shrink-0 items-center justify-center rounded-lg text-xs font-semibold min-[701px]:inline-flex ${excluded ? "bg-rail text-muted" : "bg-info-fill text-info"}`}>{initials}</span>
                    <div className="min-w-0">
                      <button type="button" aria-haspopup="dialog" className="block min-h-6 max-w-full truncate text-left text-sm font-semibold hover:underline"
                        onClick={(event) => { beginDialog(event.currentTarget); setEvidence(candidate); }}>{candidate.supplierName}</button>
                      <p className="truncate text-xs text-muted">{candidate.plannedContact?.name ?? "No RFQ recipient"}{candidate.preference?.preference === "preferred" && <> · <strong className="text-info">Preferred</strong></>}</p>
                    </div>
                  </div>
                  <span className={`flex max-w-fit items-start gap-1.5 rounded-md px-2 py-1 text-xs ${excluded ? "bg-rail text-muted" : "bg-success-fill text-success"}`}>
                    {excluded ? <><X className="size-3.5 shrink-0" aria-hidden="true" />{evidenceLabel(candidate)}</>
                      : <><CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />All lines{run.job.deliveryBasis === "supplier_pickup" ? " · Pickup" : run.job.deliveryPostalCode ? ` · Serves ${run.job.deliveryPostalCode}` : ""}</>}
                  </span>
                </li>;
              })}</ul>
            </section>;
          })}
          <p className="border-t border-divider pt-3 text-sm text-muted">Supplier not here? <Link className="font-medium text-link underline" href="/suppliers">Open the supplier directory</Link>.</p>
        </section>
      </div>}
      {scopeExceptions.length > 0 && <section className="space-y-3" aria-label="Unassigned scope issues">
        <h2 className="text-base font-semibold">Other scope issues</h2>
        {scopeExceptions.map(decision)}
      </section>}
    </>}
    <p className="flex items-center justify-center gap-1.5 text-center text-xs text-muted"><FlaskConical className="size-4" aria-hidden="true" />Synthetic workspace · No live emails or orders</p>
    {rules && <ReviewDialog title="How routing works" onClose={() => { setRules(false); restoreFocus(); }}>
      <div className="space-y-3 p-5 text-sm">
        <p>Pier uses the directory as it was when this run was planned. A supplier must cover the entire lot, serve the job’s delivery area when applicable, and have an unambiguous RFQ contact.</p>
        <p>Excluded suppliers never receive a request for that lot. Directory changes require replanning before they affect outreach.</p>
      </div>
    </ReviewDialog>}
    {evidence && <CandidateEvidence candidate={evidence} onClose={() => { setEvidence(null); restoreFocus(); }} />}
    {reviewBatch && <ReviewApproval key={`${reviewBatch.id}:${reviewBatch.sha256}`} open={reviewOpen}
      action={action} requestId={requestId} batch={reviewBatch} job={run.job}
      context={`${run.project.name} · ${run.packageName} · Rev ${run.revisionNo}`} coverageWarnings={coverageWarnings} accepted={accepted}
      blockers={gaps.map((e) => ({ id: e.id, lotNo: e.lotNo, label: e.message }))}
      onDecision={(id, lotNo) => { setReviewOpen(false); if (lotNo !== null) setSelected(lotNo); focusId(`decision-${id}`); }}
      onClose={closeBatch}
      onReload={() => { closeBatch(); setReviewBatch(null); reload(() => router.refresh()); }}
    />}
    </div>
  </>;
}
