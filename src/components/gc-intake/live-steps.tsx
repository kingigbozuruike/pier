"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { GcLiveStepsView } from "@/server/gc-intake/workspace-read-model";

type Step = "draft" | "accept" | "close";

interface StepView {
  kind: Step;
  refId: string;
  title: string;
  summary: string;
  hidden: Record<string, string>;
  fields: { name: string; label: string; multiline?: boolean; required?: boolean }[];
  choices?: { name: string; legend: string; options: { value: string; label: string }[] };
  attest: string;
  submit: string;
  pinned: string;
}

function stepsFor(steps: GcLiveStepsView, refId: string): StepView[] {
  const list: StepView[] = [];
  if (steps.draftFollowup) {
    list.push({
      kind: "draft", refId, title: "Draft the follow-up", submit: "Record the exact draft",
      summary: "Writes the follow-up draft from the register you reviewed. Nothing is sent, and approval is a separate step.",
      hidden: { forecastRevisionId: steps.draftFollowup.forecastRevisionId },
      fields: [{ name: "objective", label: "Objective" }, { name: "selection", label: "The next question" },
        { name: "bodyText", label: "Exact message body", multiline: true }],
      attest: "I reviewed this objective, question and exact body.",
      pinned: `Pinned forecast revision ${steps.draftFollowup.forecastRevisionId.slice(0, 8)}`,
    });
  }
  if (steps.acceptInquiryRevision) {
    list.push({
      kind: "accept", refId, title: "Accept the reviewed reply as a forecast revision", submit: "Accept this revision",
      summary: "Appends an immutable forecast revision from the register you reviewed. It rechecks the digest and the pinned revision.",
      hidden: { target: "inquiry", sha256: steps.acceptInquiryRevision.registerSha256,
        priorRevisionId: steps.acceptInquiryRevision.priorRevisionId ?? "" },
      fields: [{ name: "reason", label: "Why this evidence is accepted" }],
      attest: "I reviewed the cited evidence behind this exact digest.",
      pinned: `Reviewed register digest ${steps.acceptInquiryRevision.registerSha256.slice(0, 8)}`,
    });
  }
  if (steps.acceptFollowupRevision) {
    list.push({
      kind: "accept", refId, title: "Accept the reviewed follow-up reply as a forecast revision", submit: "Accept this revision",
      summary: "Appends an immutable forecast revision from the reviewed follow-up reply. It rechecks the digest and the pinned revision.",
      hidden: { target: "followup", sha256: steps.acceptFollowupRevision.reviewedSha256,
        priorRevisionId: steps.acceptFollowupRevision.priorRevisionId },
      fields: [{ name: "reason", label: "Why this evidence is accepted" }],
      attest: "I reviewed the cited evidence behind this exact digest.",
      pinned: `Reviewed reply digest ${steps.acceptFollowupRevision.reviewedSha256.slice(0, 8)}`,
    });
  }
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
  return list;
}

export function LiveSteps({ steps, refId, enabled, reason, action }: {
  steps: GcLiveStepsView; refId: string; enabled: boolean; reason: string;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const list = stepsFor(steps, refId);
  if (!list.length) return null;
  return <div className="space-y-3 border-t border-divider pt-3">
    <h3 className="font-semibold">Guarded pilot steps</h3>
    <p className="text-xs text-muted">These write only the expiring pilot store. Each rechecks the exact digest it attests.</p>
    {list.map((step) => <StepRow key={`${step.kind}:${step.title}`} step={step} enabled={enabled} reason={reason} action={action} />)}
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

function StepDialog({ step, action, close }: { step: StepView; action: (state: ActionState, form: FormData) => Promise<ActionState>; close: () => void }) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const error = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.message) error.current?.focus();
    if (state.ok) close();
  }, [state, close]);
  return <ReviewDialog title={step.title} locked={pending} onClose={close}>
    <form action={submit} className="space-y-4 p-5">
      <input type="hidden" name="kind" value={step.kind} />
      <input type="hidden" name="refId" value={step.refId} />
      {Object.entries(step.hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <p className="text-xs text-muted">{step.pinned}</p>
      {step.fields.map((field) => <label key={field.name} className="block text-sm">
        <span className="text-xs text-muted">{field.label}</span>
        {field.multiline ? <textarea name={field.name} rows={4} required className="mt-1 w-full rounded border border-divider bg-panel p-2" />
          : <input name={field.name} required className="mt-1 w-full rounded border border-divider bg-panel p-2" />}
      </label>)}
      {step.choices ? <fieldset className="space-y-2">
        <legend className="text-xs text-muted">{step.choices.legend}</legend>
        {step.choices.options.map((option, index) => <label key={option.value} className="flex min-h-11 items-center gap-3 text-sm">
          <input type="radio" name={step.choices!.name} value={option.value} required defaultChecked={index === 0}
            className="size-5 shrink-0 accent-primary" />
          {option.label}
        </label>)}
      </fieldset> : null}
      <Callout tone="info">This writes the expiring pilot store only. Nothing is sent and no supplier, spend or purchase is connected.</Callout>
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required />
        {step.attest}
      </label>
      {state.message && !state.ok ? <div ref={error} tabIndex={-1}><Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout></div> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="submit" className="btn btn-primary" disabled={pending}>{pending ? "Recording…" : step.submit}</button>
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
      </div>
    </form>
  </ReviewDialog>;
}
