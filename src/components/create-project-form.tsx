"use client";

import { useActionState } from "react";
import { createProjectAction } from "@/app/actions";
import { Field } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";

export function CreateProjectForm() {
  const [state, action, pending] = useActionState(createProjectAction, INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <Field label="Project name" name="name" error={errors.name}>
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
      <Field label="Job reference" name="jobReference" error={errors.jobReference} hint="Optional. Your internal job number.">
        <input
          id="jobReference"
          name="jobReference"
          maxLength={100}
          defaultValue={state.values?.jobReference}
          className="input"
        />
      </Field>
      <button type="submit" className="btn btn-primary" disabled={pending}>
        {pending ? "Creating…" : "Create project"}
      </button>
    </form>
  );
}
