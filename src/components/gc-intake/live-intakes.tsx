"use client";

import { useActionState, useRef, useState } from "react";
import { Badge, Card, CardHeader, formatDateTime } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { GcLiveIntakeView } from "@/server/gc-intake/workspace-read-model";

type Action = (state: ActionState, form: FormData) => Promise<ActionState>;

/**
 * Live, body-only intake. One interpreted project message, the deterministic package table read
 * from its body, and the operator's exact create/link/reject decision. No attachment is fetched,
 * nothing is sent, and the record stays in the expiring pilot store.
 */
export function LiveIntakes({ intakes, canAct, canRecord, reason, recordReason, ledgerMicros,
  inspect, record, decide }: {
  intakes: GcLiveIntakeView[]; canAct: boolean; canRecord: boolean; reason: string; recordReason: string;
  ledgerMicros: number | null; inspect: Action; record: Action; decide: Action;
}) {
  const left = ledgerMicros === null ? "" : ` — $6 cap, $${(ledgerMicros / 1_000_000).toFixed(2)} left`;
  return <Card>
    <CardHeader title="Live intake"
      description="One project message, interpreted once under the read and model gates. Attachments are not read and nothing is sent." />
    <div className="space-y-4 p-4 text-sm">
      {!canRecord ? <p className="text-xs text-muted">
        {recordReason || "Recording an intake needs the mail read gate and the model gate."}
      </p> : <RecordIntakeForm action={record} inspect={inspect} notice={`Recording interprets this message once${left}. It reads the body only.`} />}
      {intakes.length ? intakes.map((intake) => <IntakeCard key={intake.id} intake={intake} canAct={canAct} reason={reason}
        action={decide} />) : <p className="text-xs text-muted">
        No live intake recorded for this workspace yet.
      </p>}
    </div>
  </Card>;
}

function RecordIntakeForm({ action, inspect, notice }: { action: Action; inspect: Action; notice: string }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [inspectState, submitInspect, inspecting] = useActionState(inspect, INITIAL_ACTION_STATE);
  const details = inspectState.data as { messageId?: string; threadId?: string; sha256?: string; from?: string;
    subject?: string; text?: string } | undefined;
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
    {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">{state.message}</p> : null}
    {opened ? <form action={submitInspect} className="flex flex-wrap items-end gap-2">
      <label className="text-xs text-muted">Gmail message ID
        <input name="messageId" className="input mt-1 block w-full font-mono text-xs" required autoComplete="off" />
      </label>
      <button className="btn btn-secondary" disabled={inspecting}>{inspecting ? "Reading…" : "Read the retained body"}</button>
      {inspectState.message && !inspectState.ok ? <p className="text-xs text-warning" role="alert">{inspectState.message}</p> : null}
    </form> : null}
    {details ? <div className="space-y-2 rounded bg-rail p-3 text-xs">
      <p className="font-medium">From {details.from} · “{details.subject}”</p>
      <p>Message-ID <code className="break-all">{details.messageId}</code> · thread <code className="break-all">{details.threadId}</code></p>
      <p>Body digest <code className="break-all">{details.sha256}</code></p>
      <p className="whitespace-pre-wrap break-words">{details.text}</p>
      <p>Attesting pins this body digest. The interpretation reads this text once; it fetches no attachment and sends nothing.</p>
      <button type="button" className="btn btn-secondary" onClick={() => { setCaptured(details.sha256 ?? ""); }}>
        Attest this exact body
      </button>
      {details.sha256 === digest && captured ? <p className="text-success">Body digest attested.</p> : null}
    </div> : null}
    <form action={submit} className="space-y-2">
      <input type="hidden" name="messageId" value={details?.messageId ?? ""} />
      <input type="hidden" name="sha256" value={digest} />
      <p className="text-xs text-muted">The digest is filled in only by attesting the body you just read. Nothing is recorded without it.</p>
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" name="confirmed" className="mt-0.5" disabled={!digest} />
        <span>I reviewed this exact message. This reads the body only, fetches no attachment and sends nothing.</span>
      </label>
      <button className="btn btn-primary" disabled={pending || !digest}>{pending ? "Recording…" : "Record intake"}</button>
    </form>
  </div>;
}

function IntakeCard({ intake, canAct, reason, action }: { intake: GcLiveIntakeView; canAct: boolean; reason: string; action: Action }) {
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
        <dt className="text-xs text-muted">{fact.field.replaceAll("_", " ")}</dt>
        <dd className="wrap-anywhere">
          <span className="font-medium">{fact.value ?? fact.state}</span>
          <span className="block text-xs text-muted">“{fact.quote}” · {fact.location}</span>
        </dd>
      </div>)}
    </dl>
    <div>
      <h4 className="text-sm font-semibold">Packages from the body</h4>
      {intake.packages.state === "found" ? <ul className="mt-1 space-y-1 text-xs">
        {intake.packages.items.map((item) => <li key={item.code}>
          <span className="font-medium">{item.code}</span> · {item.scope ?? "scope not stated"}
          {item.needByWeek !== null ? ` · need-by week ${item.needByWeek}` : ""}
          {item.dependsOn ? ` · depends on ${item.dependsOn}` : ""} <span className="text-muted">· {item.location}</span>
        </li>)}
        <li className="text-muted">Provisional: read from the body table, not verified against a drawing or sheet.</li>
      </ul> : <p className="mt-1 text-xs text-muted">{intake.packages.reason ?? "Packages not read from this message"}.</p>}
    </div>
    <p className="text-xs text-muted">Proposal digest <code className="break-all">{intake.proposalSha256}</code> ·
      package-table digest <code className="break-all">{intake.packagesSha256}</code> ·
      body digest <code className="break-all">{intake.bodySha256}</code> · expires {formatDateTime(intake.expiresAt)}</p>
    {intake.decision ? <p className="text-xs">Decided {intake.decision.kind} by {intake.decision.decidedByName} ·{" "}
      {formatDateTime(intake.decision.decidedAt)} · {intake.decision.reason}</p> : null}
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
      {kind === "link" ? <label className="block text-xs text-muted">Existing project ID
        <input name="linkProjectId" className="input mt-1 block font-mono text-xs" required placeholder="project uuid" />
      </label> : null}
      <label className="block text-xs text-muted">Reason
        <input name="reason" className="input mt-1 block" required defaultValue="Reviewed the exact proposal and its source facts." />
      </label>
      <input type="hidden" name="refId" value={intake.id} />
      <input type="hidden" name="sha256" value={intake.proposalSha256} />
      <input type="hidden" name="packagesSha256" value={intake.packagesSha256} />
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" name="confirmed" className="mt-0.5" />
        <span>I decided against this exact proposal digest. Creating or linking writes the project only; it sends nothing.</span>
      </label>
      <button className="btn btn-primary" disabled={pending}>{pending ? "Recording…" : "Record decision"}</button>
      {state.message ? <p className={state.ok ? "text-xs text-success" : "text-xs text-warning"} role="status">{state.message}</p> : null}
    </form> : <p className="text-xs text-muted">{reason}</p>) : null}
  </section>;
}
