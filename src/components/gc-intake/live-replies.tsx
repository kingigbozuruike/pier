"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Badge, Callout, formatDateTime } from "@/components/ui";
import { inboxCopy } from "@/components/gc-intake/live-intake-copy";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { LiveInboxItemView } from "@/server/gc-intake/live-inbox";
import type { GcLiveStepsView } from "@/server/gc-intake/workspace-read-model";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

/** The sentence the operator must read before the button that spends: one metered interpretation, nothing sent. */
export function interpretNotice(ledgerMicros: number | null) {
  const left = ledgerMicros === null ? "" : ` — $6 cap, $${(ledgerMicros / 1_000_000).toFixed(2)} left`;
  return `Recording interprets this reply once against the pilot ledger${left}. It reads the reply text and sends nothing.`;
}

interface ReplyStep {
  target: "inquiry" | "followup";
  refId: string;
  mode: "record" | "review";
  sha256?: string;
}

function replySteps(steps: GcLiveStepsView): ReplyStep[] {
  const list: ReplyStep[] = [];
  if (steps.recordInquiryReply) list.push({ target: "inquiry", refId: steps.recordInquiryReply.refId, mode: "record" });
  if (steps.recordFollowupReply) list.push({ target: "followup", refId: steps.recordFollowupReply.refId, mode: "record" });
  if (steps.reviewInquiryReply) list.push({ target: "inquiry", refId: steps.reviewInquiryReply.refId, mode: "review",
    sha256: steps.reviewInquiryReply.registerSha256 });
  if (steps.reviewFollowupReply) list.push({ target: "followup", refId: steps.reviewFollowupReply.refId, mode: "review",
    sha256: steps.reviewFollowupReply.replySha256 });
  return list;
}

export function LiveReplyStepRows({ steps, detected, canReview, canRecord, reviewReason, recordReason, ledgerMicros,
  action, inspect, inbox }: {
  steps: GcLiveStepsView; /** Replies Pier itself found on this inquiry's thread. */
  detected: LiveInboxItemView[];
  canReview: boolean; canRecord: boolean; reviewReason: string; recordReason: string;
  ledgerMicros: number | null; action: Action; inspect: Action;
  inbox?: { inspectReply: Action; recordReply: Action };
}) {
  const list = replySteps(steps);
  if (!list.length) return null;
  return <div className="space-y-3 border-t border-divider pt-3">
    <h3 className="font-semibold">Replies to this inquiry</h3>
    <p className="text-xs text-muted">
      Pier watches the thread it sent on and lists the replies it finds. Recording one reads its retained text
      and runs one metered interpretation against the durable $6 ledger. Review is a separate exact-digest
      attestation; nothing feeds a forecast before it is reviewed.
    </p>
    {inbox ? <DetectedReplies detected={detected} canRecord={canRecord} recordReason={recordReason}
      ledgerMicros={ledgerMicros} inspect={inbox.inspectReply} record={inbox.recordReply} /> : null}
    {list.map((step) => <ReplyRow key={`${step.target}:${step.mode}`} step={step} enabled={step.mode === "record" ? canRecord : canReview}
      reason={step.mode === "record" ? recordReason : reviewReason} ledgerMicros={ledgerMicros} action={action} inspect={inspect}
      collapsed={step.mode === "record" && detected.length > 0} />)}
  </div>;
}

/**
 * The replies Pier found by itself. Each row is the message's own evidence — sender header, the
 * Message-ID read from the message and Gmail's authentication result — and recording it takes one
 * confirmation. There is no id to type and nothing is taken from the form.
 */
function DetectedReplies({ detected, canRecord, recordReason, ledgerMicros, inspect, record }: {
  detected: LiveInboxItemView[]; canRecord: boolean; recordReason: string; ledgerMicros: number | null;
  inspect: Action; record: Action;
}) {
  if (!detected.length) return <p className="text-xs text-muted">{inboxCopy.noReplyYet}</p>;
  return <ul className="space-y-2">
    {detected.map((item) => <li key={item.ref} className="rounded-lg border border-divider p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium wrap-anywhere">{item.subject || "Reply without a subject"}</p>
          <p className="text-xs text-muted wrap-anywhere">From {item.sender}
            {item.receivedAt ? ` · received ${formatDateTime(item.receivedAt)}` : ""}</p>
        </div>
        <Badge tone="info">Detected on this thread</Badge>
      </div>
      <DetectedReplyPanel item={item} canRecord={canRecord} recordReason={recordReason} ledgerMicros={ledgerMicros}
        inspect={inspect} record={record} />
    </li>)}
  </ul>;
}

function DetectedReplyPanel({ item, canRecord, recordReason, ledgerMicros, inspect, record }: {
  item: LiveInboxItemView; canRecord: boolean; recordReason: string; ledgerMicros: number | null;
  inspect: Action; record: Action;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [inspected, inspectAction, inspecting] = useActionState(inspect, INITIAL_ACTION_STATE);
  const [state, submit, pending] = useActionState(record, INITIAL_ACTION_STATE);
  const evidence = inspected.ok ? inspected.data as { from?: string; subject?: string; sha256?: string; text?: string;
    rfcMessageId?: string; authentication?: string; authenticated?: string; target?: string } | undefined : undefined;
  const passed = evidence?.authenticated === "passed";
  return <>
    <button ref={trigger} type="button" className="btn btn-primary mt-2" aria-haspopup="dialog" disabled={!canRecord}
      onClick={() => setOpen(true)}>Review reply</button>
    {!canRecord ? <p className="mt-1 text-xs text-muted">{recordReason}</p> : null}
    {open ? <ReviewDialog title="Review the reply Pier detected" locked={pending || inspecting} onClose={() => {
      setOpen(false); requestAnimationFrame(() => trigger.current?.focus()); }}>
      <div className="space-y-4 p-5">
        <form action={inspectAction} className="space-y-2">
          <input type="hidden" name="ref" value={item.ref} />
          <p className="text-xs text-muted">
            Reads this reply&apos;s retained text and Gmail&apos;s own authentication result for the sender.
            Nothing is interpreted yet and nothing is sent.
          </p>
          <button className="btn btn-secondary" disabled={inspecting}>{inspecting ? "Reading…" : "Read this reply"}</button>
          {inspected.message && !inspected.ok ? <Callout role="alert" tone="warning">{inspected.message}</Callout> : null}
        </form>
        {evidence ? <>
          <dl className="grid gap-3 text-sm">
            <div><dt className="text-xs text-muted">From</dt><dd className="wrap-anywhere">{evidence.from}</dd></div>
            <div><dt className="text-xs text-muted">Subject</dt><dd className="wrap-anywhere">{evidence.subject}</dd></div>
            <div><dt className="text-xs text-muted">Message-ID</dt>
              <dd><code className="break-all text-xs">{evidence.rfcMessageId}</code></dd></div>
            <div><dt className="text-xs text-muted">Answers</dt>
              <dd>{evidence.target === "followup" ? "the follow-up Pier sent into this thread" : "the inquiry"}</dd></div>
            <div><dt className="text-xs text-muted">Gmail authentication</dt>
              <dd><Badge tone={passed ? "success" : "warning"}>
                {passed ? "Passed" : "Not verified"}</Badge>{" "}
                <span className="text-xs">{evidence.authentication}</span></dd></div>
            <div><dt className="text-xs text-muted">Exact body</dt>
              <dd className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-rail p-3 text-xs">{evidence.text}</dd></div>
            <div><dt className="text-xs text-muted">Body digest</dt><dd><code className="break-all text-xs">{evidence.sha256}</code></dd></div>
          </dl>
          {passed ? null
            : <Callout role="alert" tone="warning" title="The sender is not verified">{inboxCopy.replyWarning}</Callout>}
          {state.ok ? <Callout tone="success" title="Reply recorded">{state.message}</Callout> : <form action={submit} className="space-y-3">
            <input type="hidden" name="ref" value={item.ref} />
            <input type="hidden" name="sha256" value={evidence.sha256 ?? ""} />
            <Callout tone="warning" title="Runs one metered interpretation">
              {interpretNotice(ledgerMicros)}{" "}
              The record rechecks the thread, sender, recipient, references, labels and this exact body digest first,
              and a failed recheck records nothing.
            </Callout>
            <label className="flex min-h-11 items-center gap-3 text-sm">
              <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required />
              {inboxCopy.replyConfirmSentence}
            </label>
            {state.message && !state.ok ? <Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout> : null}
            <div className="flex flex-col gap-2 sm:flex-row">
              <button type="submit" className="btn btn-primary" disabled={pending}>
                {pending ? "Interpreting once…" : "Record and interpret this reply"}</button>
              <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => {
                setOpen(false); requestAnimationFrame(() => trigger.current?.focus());
              }}>Cancel</button>
            </div>
          </form>}
        </> : null}
      </div>
    </ReviewDialog> : null}
  </>;
}

/** `collapsed` keeps the by-hand record path out of the way once Pier has found the reply itself. */
function ReplyRow({ step, enabled, reason, ledgerMicros, action, inspect, collapsed = false }: {
  step: ReplyStep; enabled: boolean; reason: string; ledgerMicros: number | null; action: Action; inspect: Action;
  collapsed?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = step.target === "inquiry" ? "inquiry reply" : "follow-up reply";
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const body = <>
    <p className="font-medium">{step.mode === "record" ? `Record the ${label}` : `Review the ${label}`}</p>
    <p className="text-xs text-muted">{step.mode === "record"
      ? "Inspect the retained text, confirm the counterpart's Sent Message-ID and the exact body digest, then interpret once."
      : `Attest the recorded reply against digest ${step.sha256?.slice(0, 8) ?? ""}.`}</p>
    <button ref={trigger} type="button" className="btn btn-secondary mt-2" aria-haspopup="dialog"
      disabled={!enabled} onClick={() => setOpen(true)}>
      {step.mode === "record" ? `Record the ${label}` : `Review this reply`}
    </button>
    {!enabled ? <p className="mt-1 text-xs text-muted">{reason}</p> : null}
    {open ? step.mode === "record"
      ? <RecordDialog step={step} label={label} ledgerMicros={ledgerMicros} action={action} inspect={inspect} close={close} />
      : <ReviewReplyDialog step={step} label={label} action={action} close={close} /> : null}
  </>;
  return collapsed
    ? <details className="rounded-lg border border-divider p-3 text-xs">
      <summary className="cursor-pointer text-link">Recovery: name a {label} by its message id instead</summary>
      <div className="mt-2 space-y-2">{body}</div>
    </details>
    : <div className="rounded-lg border border-divider p-3">{body}</div>;
}

function RecordDialog({ step, label, ledgerMicros, action, inspect, close }: {
  step: ReplyStep; label: string; ledgerMicros: number | null; action: Action; inspect: Action; close: () => void;
}) {
  const [inspected, inspectAction, inspecting] = useActionState(inspect, INITIAL_ACTION_STATE);
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [messageId, setMessageId] = useState("");
  const error = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.message) error.current?.focus();
    if (state.ok) close();
  }, [state, close]);
  const evidence = inspected.ok ? inspected.data : undefined;
  return <ReviewDialog title={`Record the ${label}`} locked={pending || inspecting} onClose={close}>
    <div className="space-y-4 p-5">
      <form action={inspectAction} className="space-y-3">
        <input type="hidden" name="target" value={step.target} />
        <input type="hidden" name="refId" value={step.refId} />
        <label className="block text-sm">
          <span className="text-xs text-muted">Gmail message ID of the reply</span>
          <input name="messageId" required value={messageId} onChange={(event) => setMessageId(event.target.value)}
            className="mt-1 w-full rounded border border-divider bg-panel p-2" />
          <span className="mt-1 block text-xs text-muted">
            Open the reply in the pilot mailbox and copy the id from the address bar after <code>/mail/u/0/#all/</code>.
            A wrong id, or a reply from another thread, is refused before anything is interpreted.
          </span>
        </label>
        <button type="submit" className="btn btn-secondary" disabled={inspecting}>
          {inspecting ? "Reading…" : "Inspect the retained text"}
        </button>
        {inspected.message && !inspected.ok ? <Callout role="alert" tone={inspected.conflict ? "warning" : "danger"}>
          {inspected.message}{/not retained|not found|thread|unavailable|candidate/i.test(inspected.message)
            ? <>{". "}Check that the id is the reply inside this pilot thread and that the pilot retention lease is healthy.</>
            : ""}
        </Callout> : null}
      </form>
      {evidence ? <>
        <dl className="grid gap-3 text-sm">
          <div><dt className="text-xs text-muted">From</dt><dd className="wrap-anywhere">{evidence.from}</dd></div>
          <div><dt className="text-xs text-muted">Subject</dt><dd className="wrap-anywhere">{evidence.subject}</dd></div>
          <div><dt className="text-xs text-muted">Exact body</dt>
            <dd className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-rail p-3 text-xs">{evidence.text}</dd></div>
          <div><dt className="text-xs text-muted">Body digest</dt><dd><code className="break-all text-xs">{evidence.sha256}</code></dd></div>
          <div><dt className="text-xs text-muted">Transport mode</dt><dd><Badge tone="warning">Live — one real interpretation</Badge></dd></div>
        </dl>
        <form action={submit} className="space-y-3">
          <input type="hidden" name="kind" value="record-reply" />
          <input type="hidden" name="target" value={step.target} />
          <input type="hidden" name="refId" value={step.refId} />
          <input type="hidden" name="messageId" value={evidence.messageId} />
          <input type="hidden" name="sha256" value={evidence.sha256} />
          <label className="block text-sm">
            <span className="text-xs text-muted">Counterpart&apos;s Sent Message-ID (from the supplier&apos;s Sent copy)</span>
            <input name="counterpartSentMessageId" required placeholder="<id@supplier.example>"
              className="mt-1 w-full rounded border border-divider bg-panel p-2" />
          </label>
          <Callout tone="warning" title="Runs one metered interpretation">
            {interpretNotice(ledgerMicros)}{" "}
            The record also rechecks the thread, sender, recipient, references, labels and this exact body digest first,
            and a failed recheck records nothing.
          </Callout>
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required />
            I compared this body digest with the counterpart&apos;s Sent copy and attest that Message-ID.
          </label>
          {state.message && !state.ok ? <div ref={error} tabIndex={-1}><Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout></div> : null}
          <div className="flex flex-col gap-2 sm:flex-row">
            <button type="submit" className="btn btn-primary" disabled={pending}>
              {pending ? "Interpreting once…" : "Record and interpret this reply"}
            </button>
            <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
          </div>
        </form>
      </> : null}
    </div>
  </ReviewDialog>;
}

function ReviewReplyDialog({ step, label, action, close }: { step: ReplyStep; label: string; action: Action; close: () => void }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const error = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.message) error.current?.focus();
    if (state.ok) close();
  }, [state, close]);
  return <ReviewDialog title={`Review the ${label}`} locked={pending} onClose={close}>
    <form action={submit} className="space-y-4 p-5">
      <input type="hidden" name="kind" value="review-reply" />
      <input type="hidden" name="target" value={step.target} />
      <input type="hidden" name="refId" value={step.refId} />
      <input type="hidden" name="sha256" value={step.sha256 ?? ""} />
      <p className="text-xs text-muted">Recorded reply digest <code className="break-all">{step.sha256}</code></p>
      <Callout tone="info">Review marks the recorded facts as reviewed with this exact digest. Unresolved facts stay provisional,
        and only cited evidence feeds the next forecast.</Callout>
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required />
        I reviewed this exact recorded reply and its cited spans.
      </label>
      {state.message && !state.ok ? <div ref={error} tabIndex={-1}><Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout></div> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="submit" className="btn btn-primary" disabled={pending}>{pending ? "Reviewing…" : "Mark this reply reviewed"}</button>
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
      </div>
    </form>
  </ReviewDialog>;
}
