"use client";

import { Ban, Link2, Plus } from "lucide-react";
import { useActionState, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Callout, Field } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { ProjectRef } from "@/server/access";

export type DecisionKind = "create" | "link" | "reject";
const actions = { create: { label: "Create new", icon: Plus }, link: { label: "Link to…", icon: Link2 }, reject: { label: "Reject", icon: Ban } };

interface Props {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  reloadHref: string;
  digest: string;
  projects: ProjectRef[];
  canCreate: boolean;
  primary: DecisionKind | null;
  defaultProjectId?: string;
  name: string;
  jobReference: string;
  revision: boolean;
  notFoundCount: number;
}

export function IntakeActions(props: Props) {
  const [choice, setChoice] = useState<DecisionKind | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  function open(event: MouseEvent<HTMLButtonElement>, kind: DecisionKind) {
    trigger.current = event.currentTarget;
    setChoice(kind);
  }
  function close() {
    setChoice(null);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  const options: DecisionKind[] = [...(props.canCreate ? ["create" as const] : []), ...(props.projects.length ? ["link" as const] : []), "reject"];
  return (
    <>
      <div className="flex flex-col gap-2 min-[480px]:flex-row min-[480px]:flex-wrap">
        {options.map((kind) => {
          const { label, icon: Icon } = actions[kind];
          return <button key={kind} type="button" aria-haspopup="dialog" onClick={(event) => open(event, kind)}
            className={`btn ${props.primary === kind ? "btn-primary" : "btn-secondary"}`}>
            <Icon aria-hidden="true" className="size-4" />{label}
          </button>;
        })}
      </div>
      <p className="mt-3 text-xs text-muted">Each decision is final. It does not confirm any unresolved facts or authorize an inquiry.</p>
      {choice ? <DecisionDialog key={choice} {...props} kind={choice} close={close} /> : null}
    </>
  );
}

function DecisionDialog({ kind, close, digest, action, reloadHref, projects, defaultProjectId, name, jobReference, revision, notFoundCount }: Props & {
  kind: DecisionKind; close: () => void;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [reason, setReason] = useState("");
  const [draftName, setName] = useState(name);
  const [reference, setReference] = useState(jobReference);
  const [projectId, setProject] = useState(defaultProjectId ?? "");
  const formRef = useRef<HTMLFormElement>(null);
  const errorSummary = useRef<HTMLDivElement>(null);
  const uid = useId();
  const errors = state.fieldErrors ?? {};
  const title = kind === "create" ? "Create new project" : kind === "link" ? "Link to a project" : "Reject message";
  useEffect(() => {
    const key = (["projectId", "name", "jobReference", "reason"] as const).find((field) => state.fieldErrors?.[field]);
    if (key) formRef.current?.querySelector<HTMLElement>(`[name="${key}"]:not([type="hidden"])`)?.focus();
    else if (state.message) errorSummary.current?.focus();
  }, [state]);

  function keepTabInside(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Tab") return;
    const dialog = event.currentTarget.closest("dialog");
    const controls = dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), a[href]');
    if (!controls?.length || event.shiftKey || event.target !== controls[controls.length - 1]) return;
    event.preventDefault();
    controls[0]?.focus();
  }
  useEffect(() => {
    const dialog = formRef.current?.closest("dialog");
    function wrapBack(event: globalThis.KeyboardEvent) {
      if (event.key !== "Tab" || !event.shiftKey) return;
      const first = dialog?.querySelector("button:not(:disabled)");
      if (event.target !== first && !(event.target instanceof HTMLElement && event.target.tagName === "H2")) return;
      const controls = dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), a[href]');
      if (!controls?.length) return;
      event.preventDefault();
      controls[controls.length - 1]?.focus();
    }
    dialog?.addEventListener("keydown", wrapBack);
    return () => dialog?.removeEventListener("keydown", wrapBack);
  }, []);
  return (
    <ReviewDialog title={title} locked={pending} onClose={close}>
      <form ref={formRef} action={submit} noValidate onKeyDown={keepTabInside} className="space-y-4 p-5">
        <input name="kind" type="hidden" value={kind} />
        <input name="proposalSha256" type="hidden" value={digest} />
        <p className="text-sm text-muted">
          {kind === "reject" ? "The original evidence stays stored. No project is created or linked."
            : revision ? "Linking records this revision’s project association. It does not accept package facts or authorize an inquiry."
              : `This records only the project decision. ${notFoundCount} fields are not Found; none are resolved here.`}
        </p>
        {kind === "create" ? (
          <>
            <Field label="Project name" name={`${uid}-name`} error={errors.name} announceError>
              <input id={`${uid}-name`} name="name" className="input" value={draftName} onChange={(e) => setName(e.target.value)}
                maxLength={200} aria-invalid={!!errors.name} aria-describedby={errors.name ? `${uid}-name-error` : undefined} required />
            </Field>
            <Field label="Job reference" name={`${uid}-reference`} error={errors.jobReference} announceError>
              <input id={`${uid}-reference`} name="jobReference" className="input" value={reference} onChange={(e) => setReference(e.target.value)}
                maxLength={100} aria-invalid={!!errors.jobReference} aria-describedby={errors.jobReference ? `${uid}-reference-error` : undefined} required />
            </Field>
          </>
        ) : null}
        {kind === "link" ? (
          <Field label="Project to link" name={`${uid}-project`} error={errors.projectId} announceError>
            <select id={`${uid}-project`} name="projectId" className="input" value={projectId} onChange={(e) => setProject(e.target.value)}
              aria-invalid={!!errors.projectId} aria-describedby={errors.projectId ? `${uid}-project-error` : undefined} required>
              <option value="">Choose a project</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}{project.jobReference ? ` · ${project.jobReference}` : ""}</option>)}
            </select>
          </Field>
        ) : null}
        <Field label={kind === "create" ? "Reason (optional)" : "Reason"} name={`${uid}-reason`} error={errors.reason} announceError
          hint={kind === "create" ? "Leave blank or enter at least 3 characters." : "Enter at least 3 characters."}>
          <textarea id={`${uid}-reason`} name="reason" rows={3} className="input" value={reason} onChange={(e) => setReason(e.target.value)}
            maxLength={500} aria-invalid={!!errors.reason} aria-describedby={`${uid}-reason-${errors.reason ? "error" : "hint"}`} required={kind !== "create"} />
        </Field>
        <p className="text-sm text-muted">This choice is final; there is no unlink or split. It records you as the actor, the time, the reason and the proposal digest it applies to.</p>
        {state.message ? (
          <div ref={errorSummary} tabIndex={-1}>
            <Callout tone={state.conflict ? "warning" : "danger"} role="alert">{state.message}</Callout>
          </div>
        ) : null}
        <div className="flex flex-col gap-2 min-[480px]:flex-row">
          {state.conflict
            ? <a href={reloadHref} className="btn btn-primary">Reload status</a>
            : <button type="submit" disabled={pending} className={`btn ${kind === "reject" ? "btn-destructive" : "btn-primary"}`}>{pending ? "Recording…" : title}</button>}
          <button type="button" disabled={pending} className="btn btn-secondary" onClick={close}>Cancel</button>
        </div>
      </form>
    </ReviewDialog>
  );
}
