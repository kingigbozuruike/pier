"use client";

import { ArrowRight, CheckCircle2, FlaskConical } from "lucide-react";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef, useState, useTransition, type RefObject } from "react";
import type { QueueBatch, SourcingReview } from "@/server/sourcing/review-queue";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { ReviewDialog } from "./review-dialog";
import { Timing } from "./forms";
import { Callout } from "../ui";
import { useReviewWorkspace } from "./review-workspace";

type Gate = { id: string; lotNo: number | null; label: string };

function ReviewApproval({ action, requestId, batch, job, context, coverageWarnings, accepted, blockers, open, onDecision, onReload, onClose }: {
  action: (state: ActionState, data: FormData) => Promise<ActionState>;
  requestId: string;
  batch: QueueBatch;
  job: SourcingReview["run"]["job"];
  context: string;
  coverageWarnings: SourcingReview["coverageWarnings"];
  accepted: Set<string>;
  blockers: Gate[];
  open: boolean;
  onDecision: (id: string, lotNo: number | null) => void;
  onReload: () => void;
  onClose: () => void;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const { rejectedBatch, setRejectedBatch } = useReviewWorkspace();
  const batchKey = `${batch.id}:${batch.sha256}`;
  const message = state.message || (rejectedBatch?.key === batchKey ? rejectedBatch.message : "");
  const [confirmed, setConfirmed] = useState(false);
  const alert = useRef<HTMLDivElement>(null);
  const remaining = coverageWarnings.filter((warning) => !accepted.has(warning.id));
  const count = batch.items.length;
  useEffect(() => {
    if (state.message) setRejectedBatch({ key: batchKey, message: state.message });
  }, [state, batchKey, setRejectedBatch]);
  useEffect(() => {
    if (open && !pending && message) alert.current?.focus();
  }, [open, pending, message]);
  const close = () => {
    setConfirmed(false);
    onClose();
  };
  const showDecision = (id: string, lotNo: number | null) => {
    setConfirmed(false);
    onDecision(id, lotNo);
  };

  return <ReviewDialog title="One batch approval" open={open} locked={pending} onClose={close}>
    <form action={submit} aria-busy={pending} className="space-y-4 p-4 sm:p-5">
      <Timing requestId={requestId} />
      <input type="hidden" name="approvalId" value={batch.id} />
      <input type="hidden" name="batchSha256" value={batch.sha256} />
      {coverageWarnings.filter((w) => accepted.has(w.id)).map((w) =>
        <input key={w.id} type="hidden" name="acknowledgedWarningId" value={w.id} />)}
      <div inert={pending} className="space-y-4">
        <div className="rounded-lg border border-divider bg-rail p-3 text-sm">
          <p className="mb-1 break-words font-semibold">{context}</p>
          <p className="flex flex-wrap gap-x-2">
            <span>{job.currency}</span><span>· Need by {job.needBy}</span><span>· Quotes due {job.responseDue ?? "not configured"}</span>
          </p>
          {job.deliveryLocation && <p className="mt-1 text-muted">Delivery to {job.deliveryLocation}</p>}
          <p className="mt-3 flex items-start gap-2 font-medium">
            <FlaskConical className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="[overflow-wrap:anywhere]">{batch.mailbox.provider} · {batch.mailbox.address}</span>
          </p>
          <p className="mt-1 text-muted">Synthetic messages are recorded, not delivered. Each recipient sees only its own request.</p>
        </div>
        {blockers.length > 0 && <Callout title="Not in this batch" tone="warning">
          <p>Pier will report this scope as a gap. Approval only queues the requests listed below.</p>
          <ul className="mt-2 space-y-2">{blockers.map((gate) => <li key={gate.id}>
            <button type="button" className="text-left underline" onClick={() => showDecision(gate.id, gate.lotNo)}>{gate.label}</button>
          </li>)}</ul>
        </Callout>}
        {remaining.length > 0 && <Callout title="Accept the thin-coverage warnings before approving" tone="warning">
          <ul className="space-y-2">{remaining.map((warning) => <li key={warning.id}>
            <button type="button" className="text-left underline" onClick={() => showDecision(warning.id, warning.lotNo)}>{warning.message}</button>
          </li>)}</ul>
        </Callout>}
        <div className="divide-y divide-divider rounded-lg border border-divider">
          {batch.items.map((item) => <details key={item.supplierId} className="p-3 text-sm">
            <summary className="cursor-pointer rounded-sm font-semibold">
              {item.supplierName} · {item.lineCount} {item.lineCount === 1 ? "line" : "lines"}
              <span className="mt-1 block pl-4 font-normal text-muted [overflow-wrap:anywhere]">{item.contactName} &lt;{item.contactEmail}&gt;</span>
            </summary>
            <p className="mt-3 text-xs text-muted">{item.rfqReference} · {item.lotNos.length === 1 ? "Lot" : "Lots"} {item.lotNos.join(", ")}</p>
            <h3 className="mt-1 font-semibold">{item.subject}</h3>
            <pre className="mt-2 whitespace-pre-wrap break-words rounded bg-rail p-3 text-xs">{item.bodyText}</pre>
          </details>)}
        </div>
        <label className="flex items-start gap-2 text-sm">
          <input className="mt-0.5" type="checkbox" name="confirmed" required checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          I reviewed every recipient, scope and exact message in this synthetic batch.
        </label>
      </div>
      {message && !pending && <div ref={alert} tabIndex={-1} role="alert" className="rounded-lg bg-danger-fill p-3 text-sm text-danger">
        <p>{message}</p>
        <p className="mt-1 font-semibold">Nothing was approved.</p>
      </div>}
      <div className="flex flex-wrap justify-end gap-2 border-t border-divider pt-4">
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Close</button>
        {message && !pending
          ? <button key="reload" type="button" className="btn btn-primary" onClick={onReload}>Reload batch</button>
          : <button key="approve" type="submit" className="btn btn-primary" disabled={pending || !confirmed || remaining.length > 0}>
            {pending ? "Approving…" : <>Approve {count} synthetic {count === 1 ? "RFQ" : "RFQs"} <ArrowRight className="size-4" aria-hidden="true" /></>}
          </button>}
      </div>
      {pending && <p className="sr-only" role="status">Approving the exact synthetic batch.</p>}
    </form>
  </ReviewDialog>;
}

export function BatchReviewControl({ batch: draft, heading, ...review }: Omit<Parameters<typeof ReviewApproval>[0], "batch" | "open" | "onClose" | "onReload"> & {
  batch: QueueBatch | null;
  heading: RefObject<HTMLHeadingElement | null>;
}) {
  const router = useRouter();
  const { setRejectedBatch } = useReviewWorkspace();
  const trigger = useRef<HTMLButtonElement>(null);
  const [batch, setBatch] = useState<QueueBatch | null>(null);
  const [open, setOpen] = useState(false);
  const [reloading, reload] = useTransition();
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else heading.current?.focus();
    });
  };
  return <>
    {draft && <button type="button" ref={trigger} className="btn btn-primary" aria-haspopup="dialog" aria-disabled={reloading} onClick={() => {
      if (!reloading) { setBatch(draft); setOpen(true); }
    }}>
      Review {draft.items.length} {draft.items.length === 1 ? "RFQ" : "RFQs"} <ArrowRight className="size-4" aria-hidden="true" />
    </button>}
    {reloading && <p role="status" className="sr-only">Reloading the current batch…</p>}
    {batch && <ReviewApproval key={`${batch.id}:${batch.sha256}`} {...review} batch={batch} open={open}
      onDecision={(id, lotNo) => { setOpen(false); review.onDecision(id, lotNo); }}
      onClose={close}
      onReload={() => { close(); setBatch(null); setRejectedBatch(null); reload(() => router.refresh()); }}
    />}
  </>;
}

export function ApprovalReceipt({ count, initiallyOpen }: { count: number; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.has("approval")) {
      url.searchParams.delete("approval");
      window.history.replaceState(null, "", url);
    }
    requestAnimationFrame(() => trigger.current?.focus());
  };
  return <>
    <button type="button" className="btn btn-secondary" aria-haspopup="dialog" ref={trigger} onClick={() => setOpen(true)}>View approval</button>
    {open && <ReviewDialog title="Approval recorded" onClose={close}>
      <div className="space-y-4 p-5">
        <Callout title="Exact batch approved" tone="success" role="status">
          <p className="flex gap-2"><CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {count} {count === 1 ? "RFQ was" : "RFQs were"} queued for the synthetic adapter. Messages are recorded, not delivered.
          </p>
        </Callout>
        <button type="button" className="btn btn-primary" onClick={close}>Continue to run</button>
      </div>
    </ReviewDialog>}
  </>;
}
