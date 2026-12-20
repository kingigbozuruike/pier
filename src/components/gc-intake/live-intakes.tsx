"use client";

import { useActionState, useRef, useState } from "react";
import { Badge, Card, CardHeader, formatDateTime } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { factLabel, intakeCopy, intakeNotice, shortDigest } from "@/components/gc-intake/live-intake-copy";
import type { GcLiveIntakeView } from "@/server/gc-intake/workspace-read-model";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

/**
 * Live, body-only intake. One interpreted project message, the deterministic package table read
 * from its body, and the operator's exact create/link/reject decision. No attachment is fetched,
 * nothing is sent, and the record stays in the expiring pilot store.
 */
export function LiveIntakes({ intakes, rejected, attachmentsEnabled, documentsEnabled, projects, canAct, canRecord,
  reason, recordReason, ledgerMicros, inspect, record, decide }: {
  intakes: GcLiveIntakeView[]; rejected: GcLiveIntakeView[]; attachmentsEnabled: boolean; documentsEnabled: boolean;
  projects: { id: string; name: string; jobReference: string | null }[];
  canAct: boolean; canRecord: boolean; reason: string; recordReason: string;
  ledgerMicros: number | null; inspect: Action; record: Action; decide: Action;
}) {
  return <Card>
    <CardHeader title="Live intake"
      description="One project message, interpreted once under the read and model gates. Nothing is sent." />
    <div className="space-y-4 p-4 text-sm">
      {!canRecord ? <p className="text-xs text-muted">
        {recordReason || "Recording an intake needs the mail read gate and the model gate."}
      </p> : <RecordIntakeForm action={record} inspect={inspect}
        notice={intakeNotice(ledgerMicros, attachmentsEnabled, documentsEnabled)}
        attachmentsEnabled={attachmentsEnabled} documentsEnabled={documentsEnabled} />}
      {intakes.length ? intakes.map((intake) => <IntakeCard key={intake.id} intake={intake} projects={projects}
        supersedable={intakes.filter((prior) => prior.id !== intake.id
          && prior.source.threadId === intake.source.threadId
          && (prior.decision?.kind === "create" || prior.decision?.kind === "link")
          && !prior.supersededBy)}
        canAct={canAct} reason={reason} action={decide} />) : <p className="text-xs text-muted">
        No live intake recorded for this workspace yet.
      </p>}
      {rejected.length ? <div className="space-y-1 border-t border-divider pt-3">
        <h3 className="text-sm font-semibold">{intakeCopy.rejectedHeading}</h3>
        <p className="text-xs text-muted">{intakeCopy.rejectedDescription}</p>
        <ul className="space-y-1 text-xs">
          {rejected.map((intake) => <li key={intake.id}>
            Intake rejected · message <code className="break-all">{intake.source.messageId}</code>
            {intake.decision ? ` · ${intake.decision.decidedByName} · ${formatDateTime(intake.decision.decidedAt)} · ${intake.decision.reason}` : null}
          </li>)}
        </ul>
        <p className="text-xs text-muted">{intakeCopy.rejectKeptLine}</p>
      </div> : null}
    </div>
  </Card>;
}

function RecordIntakeForm({ action, inspect, notice, attachmentsEnabled, documentsEnabled }: { action: Action;
  inspect: Action; notice: string; attachmentsEnabled: boolean; documentsEnabled: boolean }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [inspectState, submitInspect, inspecting] = useActionState(inspect, INITIAL_ACTION_STATE);
  const details = inspectState.data as { messageId?: string; threadId?: string; sha256?: string; from?: string;
    subject?: string; text?: string; attachments?: string } | undefined;
  const [captured, setCaptured] = useState<string | null>(null);
  const digest = captured ?? (typeof details?.sha256 === "string" ? details.sha256 : "");
  const [opened, setOpened] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="space-y-2 rounded-lg border border-divider p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 className="font-semibold">Record an intake from a retained message</h3>
        <p className="text-xs text-muted">{notice}</p>
      </div>
      <button ref={trigger} type="button" className="btn btn-secondary" onClick={() => { setCaptured(null); setOpened(true); }}>
        Inspect a message
      </button>
    </div>
    {attachmentsEnabled ? null : <p className="text-xs text-muted">{intakeCopy.attachmentsOff}</p>}
    {attachmentsEnabled && !documentsEnabled ? <p className="text-xs text-muted">{intakeCopy.readingReasonOff}</p> : null}
    {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">{state.message}</p> : null}
    {opened ? <form action={submitInspect} className="flex flex-wrap items-end gap-2">
      <label className="text-xs text-muted">Gmail message ID
        <input name="messageId" className="input mt-1 block w-full font-mono text-xs" required autoComplete="off" />
      </label>
      <button className="btn btn-secondary" disabled={inspecting}>{inspecting ? "Reading…" : "Read the retained body"}</button>
      {inspectState.message && !inspectState.ok ? <p className="text-xs text-warning" role="alert">{inspectState.message}</p> : null}
    </form> : null}
    {details ? <div className="space-y-2 rounded bg-rail p-3 text-xs">
      <p><span className="font-medium">{intakeCopy.inspectedFrom} {details.from}</span> · {intakeCopy.inspectedSubject} “{details.subject}”</p>
      <p>{intakeCopy.messageIdLabel} <code className="break-all">{details.messageId}</code> · {intakeCopy.threadLabel}{" "}
        <code className="break-all">{details.threadId}</code></p>
      <p>{intakeCopy.bodyDigestLabel} <code className="break-all">{details.sha256}</code></p>
      {details.attachments ? <div>
        <p className="font-medium">Attachments on this message</p>
        <ul className="space-y-0.5">{details.attachments.split("\n").map((line) => <li key={line}>{line}</li>)}</ul>
        <p className="text-muted">{intakeCopy.attachmentsInspectNote}</p>
      </div> : null}
      <p className="whitespace-pre-wrap break-words">{details.text}</p>
      <p>{intakeCopy.attestSentence}</p>
      <button type="button" className="btn btn-secondary" onClick={() => { setCaptured(details.sha256 ?? ""); }}>
        {intakeCopy.attestButton}
      </button>
      {details.sha256 === digest && captured ? <p className="text-success">{intakeCopy.attested}</p> : null}
    </div> : null}
    <form action={submit} className="space-y-2">
      <input type="hidden" name="messageId" value={details?.messageId ?? ""} />
      <input type="hidden" name="sha256" value={digest} />
      <p className="text-xs text-muted">{intakeCopy.digestNote}</p>
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" name="confirmed" className="mt-0.5" disabled={!digest} />
        <span>{intakeCopy.confirmSentence}</span>
      </label>
      <button className="btn btn-primary" disabled={pending || !digest}>{pending ? "Recording…" : "Record intake"}</button>
    </form>
  </div>;
}

function IntakeCard({ intake, projects, supersedable, canAct, reason, action }: { intake: GcLiveIntakeView;
  projects: { id: string; name: string; jobReference: string | null }[];
  /** Earlier intakes on this intake's own thread that a decision may replace. */
  supersedable: GcLiveIntakeView[]; canAct: boolean; reason: string; action: Action }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [kind, setKind] = useState<"create" | "link" | "reject">("create");
  const undecided = !intake.decision;
  return <section className="space-y-3 rounded-lg border border-divider p-3">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 className="font-semibold wrap-anywhere">{intake.source.subject || "Message without a subject"}</h3>
        <p className="text-xs text-muted">From {intake.source.from} · message <code className="break-all">{intake.source.messageId}</code></p>
      </div>
      {intake.decision ? <Badge tone={intake.decision.kind === "reject" ? "neutral" : "success"}>
        {intake.decision.kind === "reject" ? "Rejected" : intake.decision.kind === "create" ? "Created and linked" : "Linked"}
      </Badge> : <Badge tone="warning">Awaiting decision</Badge>}
    </div>
    <dl className="grid gap-3 min-[640px]:grid-cols-2">
      {intake.facts.map((fact) => <div key={`${fact.field}:${fact.location}`} className="min-w-0">
        <dt className="text-xs text-muted">{factLabel(fact.field)}</dt>
        <dd className="wrap-anywhere">
          <span className="font-medium">{fact.value ?? fact.state}</span>
          <span className="block text-xs text-muted">“{fact.quote}” · {fact.location}</span>
        </dd>
      </div>)}
    </dl>
    <div>
      <h4 className="text-sm font-semibold">Packages found</h4>
      {intake.packages.state === "found" ? <ul className="mt-1 space-y-1 text-xs">
        {intake.packages.items.map((item) => <li key={item.code}>
          <span className="font-medium">{item.code}</span> · {item.scope ?? "scope not stated"}
          {item.needByWeek !== null ? ` · need-by week ${item.needByWeek}` : ""}
          {item.dependsOn ? ` · depends on ${item.dependsOn}` : ""} <span className="text-muted">· {item.location}</span>
        </li>)}
        <li className="text-muted">{intakeCopy.packagesCaveat(
          // The artifact each row was read from is the first part of its location.
          intake.packages.source ?? intake.packages.items[0]?.location.split(" · ")[0] ?? null)}</li>
      </ul> : <p className="mt-1 text-xs text-muted">{intake.packages.reason ?? "Packages not read from this message"}.</p>}
    </div>
    {intake.attachments.length ? <div className="space-y-1">
      <h4 className="text-sm font-semibold">{intakeCopy.attachmentsHeading}</h4>
      <p className="text-xs text-muted">{intakeCopy.attachmentsNote}</p>
      {intake.attachmentDeclared > intake.attachments.length ? <p className="text-xs text-warning">
        {intakeCopy.attachmentsCapped(intake.attachments.length, intake.attachmentDeclared)}
      </p> : null}
      <ul className="space-y-2 text-xs">
        {intake.attachments.map((file) => <li key={file.filename}>
          <p className="wrap-anywhere">
            <span className="font-medium">{file.filename}</span> · {file.mimeType} · {Math.ceil(file.sizeBytes / 1024)} KB
            {" · "}<code className="break-all">{shortDigest(file.sha256)}</code>
            {file.state === "text_read" ? "" : <span className="ml-1 font-medium">Not read</span>}
            {file.state === "text_read" ? "" : ` · ${file.reason ?? intakeCopy.attachmentsUnread}`}
          </p>
          {file.truncated ? <p className="text-xs text-warning">{intakeCopy.attachmentsTruncated(32768)}</p> : null}
          {file.text ? <details className="mt-1">
            <summary className="cursor-pointer text-link">Show the text read from this file</summary>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-rail p-2">{file.text}</pre>
          </details> : null}
        </li>)}
      </ul>
    </div> : null}
    {intake.readings.length ? <div className="space-y-1">
      <h4 className="text-sm font-semibold">{intakeCopy.readingsHeading}</h4>
      <p className="text-xs text-muted">{intakeCopy.readingsNote}</p>
      <ul className="space-y-2 text-xs">
        {intake.readings.map((reading) => <li key={`${reading.sha256}:${reading.filename}`}>
          <p className="wrap-anywhere">
            <span className="font-medium">{reading.filename}</span>{" · "}
            {reading.documentLabel ?? "Unclassified file"}
          </p>
          {reading.state === "unreadable" ? <p className="text-warning">{intakeCopy.readingUnreadable(reading.reason)}</p> : null}
          {reading.packages.length ? <ul className="mt-1 space-y-1">
            {reading.packages.map((item) => <li key={item.code}>
              <span className="font-medium">{item.code}</span> · {item.label}
              <span className="text-muted">
                {item.scope ? ` · ${item.scope}` : ""}{item.quantity ? ` · ${item.quantity}` : ""}
                {item.needBy ? ` · need-by ${item.needBy}` : ""}{item.dependsOn ? ` · depends on ${item.dependsOn}` : ""}
              </span>
              <ul className="mt-0.5 space-y-0.5 text-muted">
                {item.citations.map((citation) => <li key={`${item.code}:${citation.field}:${citation.line}`}>
                  {citation.field}: “{citation.quote}” · line {citation.line}
                  {citation.text ? ` · ${citation.text}` : ""}
                </li>)}
              </ul>
            </li>)}
          </ul> : <p className="text-muted">{intakeCopy.readingNoPackages}</p>}
          {reading.informationNeeded.length ? <p className="text-muted">
            {intakeCopy.readingNeeded(reading.informationNeeded)}
          </p> : null}
        </li>)}
      </ul>
    </div> : null}
    <p className="text-xs text-muted">Expires {formatDateTime(intake.expiresAt)}</p>
    <Digests entries={[
      { label: "Proposal digest", value: intake.proposalSha256 },
      { label: "Package-table digest", value: intake.packagesSha256 },
      { label: "Body digest", value: intake.bodySha256 },
      ...(intake.readingsSha256 ? [{ label: "Readings digest", value: intake.readingsSha256 }] : []),
    ]} />
    {intake.decision ? <p className="text-xs">Decided {intake.decision.kind} by {intake.decision.decidedByName} ·{" "}
      {formatDateTime(intake.decision.decidedAt)} · {intake.decision.reason}</p> : null}
    {intake.supersedes ? <p className="text-xs">
      <Badge tone="info">Supersedes</Badge>{" "}
      the earlier intake “{intake.supersedes.subject}” on this Gmail thread
      {intake.supersedes.decidedAt ? ` · recorded ${formatDateTime(intake.supersedes.decidedAt)}` : ""}
    </p> : null}
    {intake.supersededBy ? <p className="text-xs text-muted">
      Superseded by the later intake “{intake.supersededBy.subject}” on this thread
      {intake.supersededBy.decidedAt ? ` · ${formatDateTime(intake.supersededBy.decidedAt)}` : ""}
    </p> : null}
    {undecided ? (canAct ? <form action={submit} className="space-y-2 border-t border-divider pt-3">
      <fieldset className="flex flex-wrap gap-4 text-xs">
        <legend className="text-sm font-semibold">Decide this intake</legend>
        {(["create", "link", "reject"] as const).map((option) => <label key={option} className="flex items-center gap-1">
          <input type="radio" name="kind" value={option} checked={kind === option} onChange={() => setKind(option)} />
          {option === "create" ? "Create a project" : option === "link" ? "Link an existing project" : "Reject"}
        </label>)}
      </fieldset>
      {kind === "create" ? <div className="flex flex-wrap gap-2">
        <label className="text-xs text-muted">Project name
          <input name="name" className="input mt-1 block" required defaultValue={intake.facts.find((fact) => fact.field === "project_name")?.value ?? ""} />
        </label>
        <label className="text-xs text-muted">Job reference
          <input name="jobReference" className="input mt-1 block" required defaultValue={intake.facts.find((fact) => fact.field === "job_reference")?.value ?? ""} />
        </label>
      </div> : null}
      {kind === "create" ? <p className="text-xs text-muted">{intakeCopy.createPrefillNote}</p> : null}
      {kind === "link" ? <label className="block text-xs text-muted">Existing project
        <select name="linkProjectId" className="input mt-1 block" required defaultValue="">
          <option value="" disabled>Choose the project this message belongs to</option>
          {projects.map((project) => <option key={project.id} value={project.id}>
            {project.name}{project.jobReference ? ` · ${project.jobReference}` : ""} · {project.id.slice(0, 8)}
          </option>)}
        </select>
      </label> : null}
      {kind === "reject" ? <p className="text-xs text-muted">{intakeCopy.rejectNote}</p> : null}
      {supersedable.length && kind !== "create" ? <label className="block text-xs text-muted">Supersedes an earlier intake on this thread (optional)
        <select name="supersedesIntakeId" className="input mt-1 block" defaultValue="">
          <option value="">Nothing — this record stands on its own</option>
          {supersedable.map((prior) => <option key={prior.id} value={prior.id}>
            {prior.source.subject || "Message without a subject"} · {prior.decision ? `decided ${prior.decision.kind}` : "undecided"}
          </option>)}
        </select>
      </label> : null}
      <label className="block text-xs text-muted">Reason
        <input name="reason" className="input mt-1 block" required placeholder={intakeCopy.reasonPlaceholder} />
      </label>
      <input type="hidden" name="refId" value={intake.id} />
      <input type="hidden" name="sha256" value={intake.proposalSha256} />
      <input type="hidden" name="packagesSha256" value={intake.packagesSha256} />
      {intake.readingsSha256 ? <input type="hidden" name="readingsSha256" value={intake.readingsSha256} /> : null}
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" name="confirmed" className="mt-0.5" />
        <span>{intakeCopy.decisionConfirmSentence}</span>
      </label>
      <button className="btn btn-primary" disabled={pending}>{pending ? "Recording…" : "Record decision"}</button>
      {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">{state.message}</p> : null}
    </form> : <p className="text-xs text-muted">{reason}</p>) : null}
  </section>;
}

function Digests({ entries }: { entries: { label: string; value: string }[] }) {
  return <div className="text-xs text-muted">
    <p>{entries.map((entry) => `${entry.label} ${shortDigest(entry.value)}`).join(" · ")}</p>
    <details className="mt-1">
      <summary className="cursor-pointer text-link">Show full digests</summary>
      <ul className="mt-1 space-y-1">{entries.map((entry) => <li key={entry.label}>
        {entry.label}: <code className="break-all">{entry.value}</code>
      </li>)}</ul>
    </details>
  </div>;
}
