"use client";

import { useActionState } from "react";
import { createProjectAction } from "@/app/actions";
import { Callout, Field } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";

export function CreateProjectForm() {
  const [state, action, pending] = useActionState(createProjectAction, INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <Field label="Project name" name="name" error={errors.name} announceError>
        <input
          id="name"
          name="name"
          required
          maxLength={200}
          defaultValue={state.values?.name}
          placeholder="e.g. Riverside Medical Office Building"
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
      {!state.ok && state.message && Object.keys(errors).length === 0 ? (
        <Callout tone="danger" role="alert">{state.message}</Callout>
      ) : null}
      <button type="submit" className="btn btn-primary" disabled={pending}>
        {pending ? "Creating…" : "Create project"}
      </button>
    </form>
  );
}
