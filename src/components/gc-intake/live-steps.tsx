"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Badge, Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { GcAcceptStepView, GcLiveStepsView } from "@/server/gc-intake/workspace-read-model";

type Step = "draft" | "accept" | "close" | "baseline" | "rebaseline" | "confirm" | "resolve-confirm";

interface StepField {
  name: string;
  label: string;
  multiline?: boolean;
  required?: boolean;
  value?: string;
  type?: "text" | "date" | "number";
  hint?: string;
  /** Where the value came from, shown beside the label: a record the operator is copying or a default. */
  source?: "record" | "default";
  /** The smallest whole number this field accepts. */
  min?: number;
  /** A unit shown inside the field, so it survives a label that wraps on a phone. */
  prefix?: string;
  suffix?: string;
  /** Only shown (and required) while another field of this step has this value. */
  showWhen?: { name: string; value: string };
}

interface StepView {
  kind: Step;
  refId: string;
  title: string;
  summary: string;
  hidden: Record<string, string>;
  fields: StepField[];
  /** Named groups of fields, rendered as fieldsets in the order they are listed here. */
  groups?: { legend: string; names: string[] }[];
  /** A choice group; `after` places it directly under that field, so its dependent fields stay close. */
  choices?: { name: string; legend: string; options: { value: string; label: string }[]; after?: string };
  select?: { name: string; label: string; options: { value: string; label: string }[] };
  attest: string;
  submit: string;
  pinned: string;
  rows?: { label: string; value: string }[];
  caveat?: string;
}

const week = (value: number | null) => value === null ? "not calculated" : `week ${value}`;

function acceptRows(step: GcAcceptStepView, prior: string | null) {
  const effect = step.nextWeek === null ? "The forecast stays unknown with this evidence."
    : `${week(step.nextWeek)}${step.weeksBeyondNeed === null ? "" : step.weeksBeyondNeed > 0 ? `, ${step.weeksBeyondNeed} weeks past the need-by` : `, ${Math.abs(step.weeksBeyondNeed)} weeks inside the need-by`}`;
  const change = step.changeFromPreviousWeeks === null ? null
    : step.changeFromPreviousWeeks === 0 ? "(No change from the pinned forecast)"
    : `(${step.changeFromPreviousWeeks > 0 ? "+" : ""}${step.changeFromPreviousWeeks} weeks against the pinned forecast)`;
  return [
    { label: "Recorded reply", value: step.replyId },
    ...(step.receivedAt ? [{ label: "Recorded at", value: step.receivedAt.toISOString().slice(0, 16).replace("T", " ") + " UTC" }] : []),
    { label: "Cited lead time", value: `${step.citedLeadWeeks} weeks · supplier assertion, unverified` },
    { label: "Cited lead basis", value: `${step.citedBasis} · supplier assertion, unverified` },
    { label: "Cited certainty", value: step.certainty },
    { label: "Effect on the forecast", value: `${effect}${change ? ` ${change}` : ""}` },
    ...(prior ? [{ label: "Supersedes", value: `Forecast revision ${prior.slice(0, 8)}` }] : []),
    { label: "Decision scope", value: "Accepting applies this evidence to the forecast only — not a plan, design approval or authority to send." },
  ];
}

function acceptStep(target: "inquiry" | "followup", refId: string, view: GcAcceptStepView): StepView {
  return {
    kind: "accept", refId, submit: "Accept this revision",
    title: target === "inquiry" ? "Accept the reviewed reply as a forecast revision"
      : "Accept the reviewed follow-up reply as a forecast revision",
    summary: "Appends an immutable forecast revision from the reply you reviewed. It rechecks the digest and the pinned revision.",
    hidden: { target, sha256: view.digest, priorRevisionId: view.priorRevisionId ?? "" },
    fields: [{ name: "reason", label: "Why this evidence is accepted" }],
    attest: "I reviewed the cited evidence behind this exact digest.",
    pinned: `Reviewed reply digest ${view.digest.slice(0, 8)}`,
    rows: acceptRows(view, view.priorRevisionId),
    caveat: "Uncited or unknown fields stay unknown; this does not accept a plan, design or any authority to send.",
  };
}

export interface LiveStepChoices {
  /** Project members who can be asked for an internal confirmation. */
  members: { id: string; name: string }[];
}

function stepsFor(steps: GcLiveStepsView, refId: string, members: { id: string; name: string }[]): StepView[] {
  const list: StepView[] = [];
  if (steps.createBaseline) {
    const { prefill } = steps.createBaseline;
    list.push({
      kind: "baseline", refId, title: "Record the forecast baseline", submit: "Record the baseline",
      summary: "Turns the reviewed reply into a first forecast: the release and need-by weeks are your stated assumptions, "
        + "and the lead time is the one the reply cites. Nothing is accepted into a forecast until this exists.",
      hidden: { sha256: steps.createBaseline.registerSha256 },
      fields: [
        { name: "requiredWeek", label: "Need-by week", type: "number", source: "record", prefix: "Week",
          hint: "From the pinned package on this inquiry", value: prefill.requiredWeek === null ? "" : String(prefill.requiredWeek) },
        { name: "originalLeadWeeks", label: "Lead weeks the reply cites", type: "number", source: "record", suffix: "weeks",
          hint: "From the reviewed reply's cited lead time",
          value: prefill.originalLeadWeeks === null ? "" : String(prefill.originalLeadWeeks) },
        { name: "startWeek", label: "Release week", type: "number", source: "default", prefix: "Week",
          hint: "Project week number the package is released", value: "16" },
        { name: "origin", label: "What week 1 is", source: "default",
          value: "Project week 1, the owner's notice to proceed" },
        { name: "dependencyRationale", label: "Why that release-to-lead relationship", source: "default",
          value: "Package dependency only: one lead after one release" },
        { name: "dependencyWeeks", label: "Overlap weeks", type: "number", suffix: "weeks", min: 1,
          showWhen: { name: "dependency", value: "overlap" },
          hint: "Required for an overlap: weeks the lead starts into the release" },
        { name: "startRationale", label: "Why that release week", source: "default",
          value: "Assumed release at the foundations milestone" },
        { name: "requiredRationale", label: "Where the need-by week comes from", source: "default",
          value: "The required-on-site week the project documents cite" },
        { name: "leadRationale", label: "Where the lead time comes from", source: "default",
          value: "The supplier's own estimate in the recorded reply" },
        { name: "reason", label: "Why this baseline", multiline: true,
          value: `Assumed release against the need-by week with the ${steps.createBaseline.packageLabel} lead time from the reply.` },
      ],
      groups: [
        { legend: "From the record", names: ["requiredWeek", "originalLeadWeeks"] },
        { legend: "Assumptions you are signing for",
          names: ["startWeek", "origin", "dependencyWeeks", "dependencyRationale", "startRationale", "requiredRationale",
            "leadRationale", "reason"] },
      ],
      choices: { name: "dependency", legend: "Release against lead time", options: [
        { value: "sequential", label: "Sequential — the lead starts when the release is complete" },
        { value: "overlap", label: "Overlap — the lead starts N weeks into the release" },
        { value: "unknown", label: "Unknown — the documents do not say" }], after: "origin" },
      attest: "I reviewed the need-by week, the cited lead time and the assumptions above.",
      pinned: `Reviewed reply digest ${steps.createBaseline.registerSha256.slice(0, 8)}`,
      rows: [{ label: "Package", value: steps.createBaseline.packageLabel },
        { label: "Purpose", value: "A planning assumption record — not a supplier commitment, an award or a release." }],
    });
  }
  if (steps.rebaseline) {
    list.push({
      kind: "rebaseline", refId, title: "Change the need-by week", submit: "Record the re-baseline",
      summary: "The owner moved the required installation date. This appends the next baseline version and keeps the "
        + "current one as history; any approval pinned to the old version must be renewed.",
      hidden: { priorBaselineVersion: String(steps.rebaseline.priorBaselineVersion) },
      fields: [{ name: "requiredWeek", label: "New need-by project week", value: String(steps.rebaseline.currentRequiredWeek) },
        { name: "reason", label: "Why the need-by date moved" }],
      attest: "I recorded the owner's changed need-by date and its reason.",
      pinned: `Baseline version ${steps.rebaseline.priorBaselineVersion} · need-by week ${steps.rebaseline.currentRequiredWeek}`,
      caveat: "This writes the expiring pilot store only. It does not change a supplier statement and nothing is sent.",
    });
  }
  if (steps.draftFollowup) {
    const prefill = steps.draftFollowup.prefill;
    list.push({
      kind: "draft", refId, title: prefill ? "Draft the chase (past the return-by date)" : "Draft the follow-up",
      submit: "Record the exact draft",
      summary: prefill
        ? "Proposes a chase from the unanswered request. Nothing is sent, scheduled or repeated: edit the text and approve this exact draft yourself."
        : "Writes the follow-up draft from the register you reviewed. Nothing is sent, and approval is a separate step.",
      hidden: { forecastRevisionId: steps.draftFollowup.forecastRevisionId },
      fields: [{ name: "objective", label: "Objective", value: prefill?.objective },
        { name: "selection", label: "The next question", value: prefill?.selection },
        { name: "bodyText", label: "Exact message body", multiline: true, value: prefill?.bodyText }],
      attest: "I reviewed this objective, question and exact body.",
      pinned: `Pinned forecast revision ${steps.draftFollowup.forecastRevisionId.slice(0, 8)}`,
      rows: [{ label: "Goes to", value: `${steps.draftFollowup.to} · the approved trade directory contact for this package` },
        { label: "Subject", value: steps.draftFollowup.subject },
        { label: "Status", value: "Draft only — not sent. Sending is a separate step that can only follow this exact approval." }],
      ...(prefill ? { caveat: prefill.basis } : {}),
    });
  }
  if (steps.acceptInquiryRevision) list.push(acceptStep("inquiry", refId, steps.acceptInquiryRevision));
  if (steps.acceptFollowupRevision) list.push(acceptStep("followup", refId, steps.acceptFollowupRevision));
  if (steps.closeFollowup) {
    list.push({
      kind: "close", refId, title: "Close the follow-up", submit: "Record the closure",
      summary: "Attests the stored assessment for this follow-up. Closure is not trade or design approval.",
      hidden: { sha256: steps.closeFollowup.assessmentSha256, forecastRevisionId: steps.closeFollowup.forecastRevisionId },
      fields: [{ name: "note", label: "Closure note", multiline: true }],
      choices: { name: "resolution", legend: "Resolution", options: steps.closeFollowup.resolvable
        ? [{ value: "resolved", label: "Resolved — the objective is met" }, { value: "unresolved", label: "Unresolved — close it anyway" }]
        : [{ value: "unresolved", label: "Unresolved — the objective stays open" }] },
      attest: "I reviewed this assessment and the evidence it cites.",
      pinned: `Assessment digest ${steps.closeFollowup.assessmentSha256.slice(0, 8)}`,
    });
  }
  if (steps.requestConfirmation) {
    list.push({
      kind: "confirm", refId, title: "Request an internal confirmation", submit: "Record the request",
      summary: "Asks one project member to confirm an ambiguous scope, contact or date. It is a record in Pier; no email "
        + "is sent and the counterpart never sees it.",
      hidden: { missingFacts: steps.requestConfirmation.missing.length
        ? steps.requestConfirmation.missing.join(",") : "-" },
      fields: [{ name: "question", label: "What must they confirm", multiline: true,
        value: steps.requestConfirmation.suggestedQuestion },
        { name: "dueOn", label: "Due date — required, a project date to answer by", type: "date" }],
      select: { name: "assigneeId", label: "Project member to confirm",
        options: members.map((member) => ({ value: member.id, label: member.name })) },
      attest: "I chose the person and the question; the record is internal only.",
      rows: [{ label: "Scope", value: "Internal record only — no email is sent, and nothing is awarded or released." },
        { label: "Status", value: "Not sent. The counterpart never sees this request." }],
      pinned: steps.requestConfirmation.missing.length
        ? `Missing from the record: ${steps.requestConfirmation.missing.join(", ")}`
        : "No missing fact recorded for this package",
    });
  }
  return list;
}

export function LiveSteps({ steps, refId, enabled, reason, action, members = [] }: {
  steps: GcLiveStepsView; refId: string; enabled: boolean; reason: string;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  members?: { id: string; name: string }[];
}) {
  const list = stepsFor(steps, refId, members);
  const requests = steps.internalRequests ?? [];
  if (!list.length && !requests.length) return null;
  return <div className="space-y-3 border-t border-divider pt-3">
    <h3 className="font-semibold">Guarded pilot steps</h3>
    <p className="text-xs text-muted">These write only the expiring pilot store. Each rechecks the exact digest it attests.</p>
    {requests.length ? <div className="space-y-2">
      <h4 className="text-sm font-semibold">Internal confirmations</h4>
      {requests.map((request) => <InternalRequestRow key={request.id} request={request}
        enabled={enabled} reason={reason} action={action} />)}
    </div> : null}
    {list.map((step) => <StepRow key={`${step.kind}:${step.title}`} step={step} enabled={enabled} reason={reason} action={action} />)}
  </div>;
}

const requestTone = { open: "warning", answered: "success", withdrawn: "neutral" } as const;

/** One internal confirmation request and the way to close it, never a send. */
function InternalRequestRow({ request, enabled, reason, action }: {
  request: GcLiveStepsView["internalRequests"][number]; enabled: boolean; reason: string;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  return <div className="rounded-lg border border-divider p-3 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <Badge tone={requestTone[request.status]}>{request.status === "open" ? "Open" : request.status === "answered" ? "Answered" : "Withdrawn"}</Badge>
      <span className="text-muted">{request.assigneeName} · due {request.dueOn}</span>
    </div>
    <p className="mt-1">{request.question}</p>
    {request.missingFacts.length ? <p className="text-muted">Missing: {request.missingFacts.join(", ")}</p> : null}
    {request.status === "open" ? <StepRow enabled={enabled} reason={reason} action={action} step={{
      kind: "resolve-confirm", refId: request.id, title: "Close this confirmation", submit: "Record the outcome",
      summary: "Records what the project member confirmed, or withdraws the request. Nothing is sent.",
      hidden: {}, fields: [{ name: "note", label: "What was confirmed, or why it is withdrawn", multiline: true }],
      choices: { name: "status", legend: "Outcome", options: [
        { value: "answered", label: "Answered — the fact is confirmed" },
        { value: "withdrawn", label: "Withdrawn — no longer needed" }] },
      attest: "I recorded that outcome.", pinned: `Request ${request.id.slice(0, 8)}`,
    }} /> : null}
  </div>;
}

function StepRow({ step, enabled, reason, action }: {
  step: StepView; enabled: boolean; reason: string;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  return <div className="rounded-lg border border-divider p-3">
    <p className="font-medium">{step.title}</p>
    <p className="text-xs text-muted">{step.summary}</p>
    <button ref={trigger} type="button" className="btn btn-secondary mt-2" aria-haspopup="dialog"
      disabled={!enabled} onClick={() => setOpen(true)}>{step.submit}</button>
    {!enabled ? <p className="mt-1 text-xs text-muted">{reason}</p> : null}
    {open ? <StepDialog step={step} action={action} close={close} /> : null}
  </div>;
}

function NumberedField({ field, form }: { field: StepField; form: "number" }) {
  void form;
  const [value, setValue] = useState(field.value ?? "");
  const [edited, setEdited] = useState(false);
  const [dirty, setDirty] = useState(false);
  return <label className="block text-sm">
    <span className="flex flex-wrap items-baseline gap-2 text-xs text-muted">
      {field.label}
      {field.source ? <Badge tone={field.source === "record" ? "info" : "neutral"}>
        {field.source === "record" ? "From the record" : "Default"}</Badge> : null}
      {dirty ? <span className="text-warning">Edited</span> : null}
    </span>
    <span className="mt-1 flex w-full items-center gap-2 rounded border border-divider bg-panel px-2">
      {field.prefix ? <span aria-hidden="true" className="text-sm text-muted">{field.prefix}</span> : null}
      <input name={field.name} type="number" inputMode="numeric" min={field.min ?? 0} step={1} required={field.required !== false}
        value={value} onChange={(event) => { setValue(event.target.value); setDirty(event.target.value !== (field.value ?? "")); }}
        className="w-full appearance-none bg-transparent p-2 outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        onBlur={() => setEdited(true)} data-edited={edited} />
      {field.suffix ? <span aria-hidden="true" className="text-sm text-muted">{field.suffix}</span> : null}
    </span>
    {field.hint ? <span className="mt-1 block text-xs text-muted">{field.hint}</span> : null}
  </label>;
}

function StepDialog({ step, action, close }: { step: StepView; action: (state: ActionState, form: FormData) => Promise<ActionState>; close: () => void }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [attested, setAttested] = useState(false);
  const [choice, setChoice] = useState<Record<string, string>>(() =>
    Object.fromEntries(step.choices ? [[step.choices.name, step.choices.options[0]?.value ?? ""]] : []));
  const error = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.message) error.current?.focus();
    if (state.ok) close();
  }, [state, close]);
  const visible = (field: StepField) => !field.showWhen || choice[field.showWhen.name] === field.showWhen.value;
  const renderField = (field: StepField) => {
    if (!visible(field)) return null;
    if (field.type === "number") return <NumberedField key={field.name} field={field} form="number" />;
    return <label key={field.name} className="block text-sm">
      <span className="flex flex-wrap items-baseline gap-2 text-xs text-muted">
        {field.label}
        {field.source ? <Badge tone={field.source === "record" ? "info" : "neutral"}>
          {field.source === "record" ? "From the record" : "Default"}</Badge> : null}
      </span>
      {field.multiline ? <textarea name={field.name} rows={6} required={field.required !== false}
        defaultValue={field.value} className="mt-1 w-full rounded border border-divider bg-panel p-2" />
        : <input name={field.name} type={field.type ?? "text"} required={field.required !== false}
          defaultValue={field.value} className="mt-1 w-full rounded border border-divider bg-panel p-2" />}
      {field.hint ? <span className="mt-1 block text-xs text-muted">{field.hint}</span> : null}
    </label>;
  };
  const groups = step.groups?.length
    ? step.groups.map((group) => ({ legend: group.legend,
      fields: group.names.flatMap((name) => step.fields.filter((field) => field.name === name)) }))
    : [{ legend: null as string | null, fields: step.fields }];
  const choices = step.choices ? <fieldset className="space-y-2">
    <legend className="text-xs text-muted">{step.choices.legend}</legend>
    {step.choices.options.map((option, index) => <label key={option.value} className="flex min-h-11 items-center gap-3 text-sm">
      <input type="radio" name={step.choices!.name} value={option.value} required defaultChecked={index === 0}
        className="size-5 shrink-0 accent-primary"
        onChange={() => setChoice((current) => ({ ...current, [step.choices!.name]: option.value }))} />
      {option.label}
    </label>)}
  </fieldset> : null;
  return <ReviewDialog title={step.title} locked={pending} onClose={close}>
    <form action={submit} className="space-y-4 p-5">
      <input type="hidden" name="kind" value={step.kind} />
      <input type="hidden" name="refId" value={step.refId} />
      {Object.entries(step.hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <p className="text-xs text-muted">{step.pinned}</p>
      {step.rows ? <dl className="grid gap-2 text-sm">{step.rows.map((row) => <div key={row.label}>
        <dt className="text-xs text-muted">{row.label}</dt>
        <dd className="wrap-anywhere">{row.value}</dd>
      </div>)}</dl> : null}
      {groups.map((group, index) => {
        const after = step.choices?.after;
        const body = group.fields.filter(visible).flatMap((field) => {
          const rendered = renderField(field);
          return after === field.name && choices ? [rendered, <div key={`${field.name}-choices`}>{choices}</div>] : [rendered];
        });
        return <div key={group.legend ?? `group-${index}`} className="space-y-3">
          {group.legend ? <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">{group.legend}</legend>
            {body}
          </fieldset> : body}
        </div>;
      })}
      {!step.choices?.after && choices}
      {step.select ? <label className="block text-sm">
        <span className="text-xs text-muted">{step.select.label}</span>
        <select name={step.select.name} required defaultValue={step.select.options[0]?.value}
          className="mt-1 w-full rounded border border-divider bg-panel p-2">
          {step.select.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label> : null}
      <Callout tone="info">{step.caveat ?? "This writes the expiring pilot store only. Nothing is sent and no supplier, spend or purchase is connected."}</Callout>
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required
          checked={attested} onChange={(event) => setAttested(event.target.checked)} />
        {step.attest}
      </label>
      {!attested ? <p className="text-xs text-muted">Tick the line above to enable this button.</p> : null}
      {state.message && !state.ok ? <div ref={error} tabIndex={-1}><Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout></div> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="submit" className="btn btn-primary" disabled={pending || !attested}>{pending ? "Recording…" : step.submit}</button>
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
      </div>
    </form>
  </ReviewDialog>;
}
