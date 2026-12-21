"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Badge, Callout, Card, CardHeader, EmptyState, formatDateTime } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { inboxCopy } from "@/components/gc-intake/live-intake-copy";
import type { LiveInboxItemView, LiveInboxView } from "@/server/gc-intake/live-inbox";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

const reasonCopy: Record<string, string> = {
  project_candidate: "The mailbox admitted this as a project message.",
  unverified_sender: "Gmail did not authenticate this sender, so Pier is asking rather than assuming.",
  participant_mismatch: "The sender or recipient does not match this mailbox's own correspondence.",
  reference_mismatch: "This message quotes a reference Pier cannot place on a thread it knows.",
  multiple_projects: "The subject names more than one project.",
  insufficient_signals: "Pier has no approved sender for this project yet, so it is asking you rather than assuming.",
  invalid_metadata: "The message's headers are malformed, so Pier will not rely on them.",
  known_reply: "A reply on a thread Pier sent on.",
};

/** The hours a row has left, from the snapshot the page was rendered with, so hydration is stable. */
function countdown(expiresAt: Date, asOf: Date) {
  const minutes = Math.max(0, Math.round((expiresAt.getTime() - asOf.getTime()) / 60_000));
  if (minutes >= 120) return `${Math.floor(minutes / 60)} hours`;
  if (minutes >= 60) return "1 hour";
  return `${Math.max(minutes, 1)} minutes`;
}

const status = (item: LiveInboxItemView) => item.intake?.decision === "create" ? { tone: "success" as const, label: "Created and linked" }
  : item.intake?.decision === "link" ? { tone: "success" as const, label: "Linked to a project" }
    : item.intake?.decision === "reject" ? { tone: "neutral" as const, label: "Rejected" }
      : item.intake ? { tone: "info" as const, label: "Recorded, awaiting a decision" }
        : { tone: "warning" as const, label: "Awaiting review" };

/**
 * The project inbox. Pier checks the connected mailbox itself — on the button, when the page opens,
 * and on a short interval — and lists the messages that check admitted. Nothing here shows or asks for
 * a message id: a row is reviewed from its handle, and the review reads the retained body and the parts
 * the message declares before the operator confirms the one metered intake.
 */
export function ProjectInbox({ inbox, canCheck, checkReason, ruleNote, canRecord, recordReason, ledgerMicros, asOf,
  action, inspect, record }: {
  inbox: LiveInboxView; canCheck: boolean; checkReason: string;
  /** Why the inbox has no project rule to recognise project mail by, when it has none. */
  ruleNote?: string | null;
  canRecord: boolean; recordReason: string;
  ledgerMicros: number | null; asOf: Date; action: Action; inspect: Action; record: Action;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const form = useRef<HTMLFormElement>(null);
  // The first check when the page opens, then one a minute for as long as the page stays open. The
  // cooldown is a snapshot of the last check, so it only decides whether to check now — it never stops
  // the timer, or a page left open would stop finding mail. The server refuses a second check inside
  // its own window, so a reload cannot become a burst of provider requests.
  useEffect(() => {
    if (!canCheck) return;
    const source = form.current?.elements.namedItem("source");
    if (source instanceof HTMLInputElement) source.value = "auto";
    if (inbox.nextCheckInSeconds === 0) form.current?.requestSubmit();
    const timer = setInterval(() => form.current?.requestSubmit(), 60_000);
    return () => clearInterval(timer);
  }, [canCheck, inbox.nextCheckInSeconds]);
  const projectMessages = inbox.items.filter((item) => item.kind === "project_message");
  return <Card>
    <CardHeader title="Project inbox"
      description={`${inboxCopy.checkScope} ${inboxCopy.checkNote}`}
      actions={<form ref={form} action={submit}>
        <input type="hidden" name="source" value="button" />
        <button className="btn btn-primary" disabled={pending || !canCheck}>
          {pending ? inboxCopy.checking : inboxCopy.checkButton}</button>
      </form>} />
    <div className="space-y-4 p-4 text-sm">
      {!canCheck ? <p className="text-xs text-muted">{checkReason || "Checking the mailbox needs the mail read gate."}</p> : null}
      <p className="text-xs text-muted">
        {inbox.checkedAt ? `Last checked ${formatDateTime(inbox.checkedAt)}.` : "This mailbox has not been checked from this project yet."}
        {inbox.nextCheckInSeconds > 0 ? ` The next check can run in ${inbox.nextCheckInSeconds} seconds.` : ""}
      </p>
      {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">{state.message}</p> : null}
      {ruleNote ? <Callout tone="warning" title="No project rule for this mailbox">{ruleNote} Until the protected
        policy names this project&apos;s job ids and subject phrases, the check cannot tell project mail from the
        rest and will not list it.</Callout> : null}
      {inbox.withheldReason ? <Callout role="status" tone="warning">{inbox.withheldReason}</Callout> : null}
      {!projectMessages.length ? <EmptyState title={inboxCopy.emptyTitle}>{inboxCopy.emptyBody}</EmptyState> : <ul className="space-y-3">
        {projectMessages.map((item) => <InboxCard key={item.ref} item={item} asOf={asOf} canRecord={canRecord}
          recordReason={recordReason} ledgerMicros={ledgerMicros} inspect={inspect} record={record} />)}
      </ul>}
    </div>
  </Card>;
}

function InboxCard({ item, asOf, canRecord, recordReason, ledgerMicros, inspect, record }: {
  item: LiveInboxItemView; asOf: Date; canRecord: boolean; recordReason: string; ledgerMicros: number | null;
  inspect: Action; record: Action;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const badge = status(item);
  const unauthenticated = item.reason === "unverified_sender";
  const close = () => { setOpen(false); requestAnimationFrame(() => trigger.current?.focus()); };
  return <li className="space-y-3 rounded-lg border border-divider p-3">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 className="font-semibold wrap-anywhere">{item.subject || "Message without a subject"}</h3>
        <p className="text-xs text-muted wrap-anywhere">
          From {item.sender}{item.receivedAt ? ` · received ${formatDateTime(item.receivedAt)}` : ""}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {unauthenticated ? <Badge tone="danger">{inboxCopy.badgeUnauthenticated}</Badge>
          : item.reason === "insufficient_signals" ? <Badge tone="warning">{inboxCopy.badgeUnapproved}</Badge> : null}
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </div>
    </div>
    {unauthenticated ? <Callout tone="warning">{inboxCopy.unverifiedNotice}</Callout> : null}
    <p className="text-xs text-muted">
      {!item.partsListed ? "The attachments this message declares were not listed on this check."
        : item.attachmentDeclared
          ? <>{item.attachmentDeclared} attachment{item.attachmentDeclared === 1 ? "" : "s"} declared:{" "}
            {item.attachments.map((file) => `${file.filename} · ${file.mimeType} · ${Math.ceil(file.sizeBytes / 1024)} KB`).join(" · ")}</>
          : "No attachment declared."}
    </p>
    <p className="text-xs text-muted">{reasonCopy[item.reason] ?? "Pier admitted this message from the mailbox."}</p>
    <p className="text-xs text-muted">{inboxCopy.rowExpiry} {countdown(item.expiresAt, asOf)} · {formatDateTime(item.expiresAt)}.</p>
    {item.intake ? <p className="text-xs">
      Intake recorded {item.intake.decision ? "and decided" : "and awaiting your decision"}.
      {item.intake.decision ? "" : " Decide it in the intake list below, where its cited readings are."}
    </p> : null}
    {!item.intake ? <>
      <button ref={trigger} type="button" aria-haspopup="dialog" disabled={!canRecord}
        className={unauthenticated ? "btn btn-secondary" : "btn btn-primary"}
        onClick={() => setOpen(true)}>{inboxCopy.reviewButton}</button>
      {!canRecord ? <p className="text-xs text-muted">{recordReason}</p> : null}
    </> : null}
    {open ? <ReviewDialog title={inboxCopy.reviewButton} locked={false} onClose={close}>
      <ReviewPanel item={item} ledgerMicros={ledgerMicros} inspect={inspect} record={record} />
    </ReviewDialog> : null}
  </li>;
}

function ReviewPanel({ item, ledgerMicros, inspect, record }: {
  item: LiveInboxItemView; ledgerMicros: number | null; inspect: Action; record: Action;
}) {
  const [inspected, inspectAction, inspecting] = useActionState(inspect, INITIAL_ACTION_STATE);
  const [state, submit, pending] = useActionState(record, INITIAL_ACTION_STATE);
  const details = inspected.ok ? inspected.data as { from?: string; subject?: string; sha256?: string; text?: string;
    attachments?: string } | undefined : undefined;
  return <div className="space-y-4 p-5">
    <form action={inspectAction} className="space-y-2">
      <input type="hidden" name="ref" value={item.ref} />
      <p className="text-sm font-medium">{inboxCopy.reviewButton}</p>
      <p className="text-xs text-muted">{inboxCopy.reviewNote}</p>
      <button className="btn btn-secondary" disabled={inspecting}>
        {inspecting ? inboxCopy.reading : inboxCopy.readButton}</button>
      {inspected.message && !inspected.ok ? <Callout role="alert" tone="warning" title="Nothing was read">
        {inspected.message}</Callout> : null}
    </form>
    {details ? <>
      <dl className="space-y-2 text-xs">
        <div><dt className="text-muted">From</dt><dd className="wrap-anywhere">{details.from}</dd></div>
        <div><dt className="text-muted">Subject</dt><dd className="wrap-anywhere">“{details.subject}”</dd></div>
        {details.attachments ? <div><dt className="text-muted">Attachments</dt>
          <dd><ul className="space-y-0.5">{details.attachments.split("\n").map((line) => <li key={line}>{line}</li>)}</ul></dd></div>
          : <div><dt className="text-muted">Attachments</dt><dd>None declared on this message.</dd></div>}
        <div><dt className="text-muted">Exact body</dt>
          <dd className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-panel p-2">{details.text}</dd></div>
        <div><dt className="text-muted">Body digest</dt><dd><code className="break-all">{details.sha256}</code></dd></div>
      </dl>
      {state.ok ? <Callout tone="success" title="Intake recorded">{state.message}</Callout> : <form action={submit} className="space-y-2">
        <input type="hidden" name="ref" value={item.ref} />
        <input type="hidden" name="sha256" value={details.sha256 ?? ""} />
        <Callout tone="info" title="One metered intake">{inboxCopy.recordNote(ledgerMicros)}</Callout>
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" name="confirmed" className="mt-0.5" />
          <span>{inboxCopy.confirmSentence}</span>
        </label>
        <button className="btn btn-primary" disabled={pending || !details.sha256}>
          {pending ? inboxCopy.recording : inboxCopy.recordButton}</button>
        {state.message ? <p className="text-xs text-warning" role="status">{state.message}</p> : null}
      </form>}
    </> : null}
  </div>;
}
