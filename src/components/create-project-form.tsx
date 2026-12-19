"use client";

import { useActionState, useEffect, useRef } from "react";
import { createProjectAction } from "@/app/actions";
import { Callout, Field } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import { projectPhaseLabels, projectTypeLabels } from "@/server/project-intake/profile";

const types = Object.entries(projectTypeLabels) as [string, string][];
const phases = Object.entries(projectPhaseLabels) as [string, string][];

export function CreateProjectForm({ reading }: { reading: boolean }) {
  const [state, action, pending] = useActionState(createProjectAction, INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  const form = useRef<HTMLFormElement>(null);
  // A rejected submit puts the cursor on the field that needs fixing, so the message is on screen
  // even when the panel is scrolled to its middle.
  useEffect(() => {
    const first = Object.keys(state.fieldErrors ?? {})[0];
    if (!first) return;
    const field = form.current?.querySelector<HTMLElement>(`[name="${first}"]`);
    field?.focus({ preventScroll: true });
    field?.scrollIntoView({ block: "center" });
  }, [state]);
  return (
    <form ref={form} action={action} className="max-h-[calc(100dvh-9rem)] space-y-4 overflow-y-auto px-5 py-4" noValidate>
      <Field label="Project name" name="name" error={errors.name} announceError>
        <input
          id="name"
          name="name"
          required
          data-autofocus
          maxLength={200}
          defaultValue={state.values?.name}
          placeholder="e.g. Summit Office Development"
          aria-invalid={errors.name ? true : undefined}
          aria-describedby={errors.name ? "name-error" : undefined}
          className={`input ${errors.name ? "input-invalid" : ""}`}
        />
      </Field>
      <Field label="Job reference" name="jobReference" error={errors.jobReference} announceError hint="Optional. Your internal job number.">
        <input
          id="jobReference"
          name="jobReference"
          maxLength={100}
          defaultValue={state.values?.jobReference}
          aria-invalid={errors.jobReference ? true : undefined}
          aria-describedby={errors.jobReference ? "jobReference-error" : "jobReference-hint"}
          className="input"
        />
      </Field>
      <Field label="Location" name="location" error={errors.location} announceError hint="Optional. City and state.">
        <input
          id="location"
          name="location"
          maxLength={200}
          defaultValue={state.values?.location}
          aria-invalid={errors.location ? true : undefined}
          aria-describedby={errors.location ? "location-error" : "location-hint"}
          className="input"
        />
      </Field>
      <div className="grid gap-4 min-[420px]:grid-cols-2">
        <Field label="Owner" name="owner" error={errors.owner} announceError hint="Optional.">
          <input
            id="owner"
            name="owner"
            maxLength={200}
            defaultValue={state.values?.owner}
            aria-invalid={errors.owner ? true : undefined}
            aria-describedby={errors.owner ? "owner-error" : "owner-hint"}
            className="input"
          />
        </Field>
        <Field label="Architect" name="architect" error={errors.architect} announceError hint="Optional.">
          <input
            id="architect"
            name="architect"
            maxLength={200}
            defaultValue={state.values?.architect}
            aria-invalid={errors.architect ? true : undefined}
            aria-describedby={errors.architect ? "architect-error" : "architect-hint"}
            className="input"
          />
        </Field>
      </div>
      <div className="grid gap-4 min-[420px]:grid-cols-2">
        <Field label="Project type" name="projectType" error={errors.projectType}>
          <select id="projectType" name="projectType" defaultValue={state.values?.projectType ?? ""} className="input">
            <option value="">Not stated</option>
            {types.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <Field label="Design phase" name="phase" error={errors.phase}>
          <select id="phase" name="phase" defaultValue={state.values?.phase ?? ""} className="input">
            <option value="">Not stated</option>
            {phases.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Project documents" name="documents" error={errors.documents} announceError
        hint={<>
          Optional. Owner program, schematic narrative, specification sections, preliminary schedule or package list:
          CSV, Excel, PDF, text or markdown, up to 8 files and 10 MB each. Documents are kept as received.{" "}
          {reading
            ? "Pier reads them to propose packages, each value quoting its source line; nothing is approved."
            : "Reading is switched off for this workspace, so they are kept and not read; nothing is approved."}
        </>}>
        <input
          id="documents"
          name="documents"
          type="file"
          multiple
          accept=".csv,.tsv,.txt,.md,.markdown,.pdf,.xlsx"
          aria-invalid={errors.documents ? true : undefined}
          aria-describedby={errors.documents ? "documents-error" : "documents-hint"}
          className="input file:mr-3 file:rounded file:border-0 file:bg-rail file:px-2 file:py-1 file:text-sm file:text-fg"
        />
      </Field>
      {!state.ok && state.message && Object.keys(errors).length === 0 ? (
        <Callout tone="danger" role="alert">{state.message}</Callout>
      ) : null}
      <button type="submit" className="btn btn-primary" disabled={pending}>
        {pending ? "Creating…" : "Create project"}
      </button>
    </form>
  );
}
