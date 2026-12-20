"use client";

import { useActionState } from "react";
import { Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";

/**
 * Reading documents is the one metered step on this page, so the button says how many calls it
 * will make and the result of the last attempt stays visible instead of vanishing on reload.
 */
export function ReadDocumentsForm({ action, count, enabled, reason }: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  count: number;
  enabled: boolean;
  reason: string;
}) {
  const [state, formAction, pending] = useActionState(action, INITIAL_ACTION_STATE);
  if (!enabled) {
    return <Callout title="Reading is switched off" tone="warning">{reason}</Callout>;
  }
  return (
    <form action={formAction} className="space-y-3">
      <p className="text-sm text-muted">
        Reading classifies each document and proposes packages from its own text, with a quote for every value.
        Each document costs one model call against the workspace budget; nothing is sent and no package is committed.
      </p>
      <button type="submit" className="btn btn-primary" disabled={pending}>
        {pending ? "Reading…" : `Read ${count} document${count === 1 ? "" : "s"}`}
      </button>
      {state.message ? (
        <p role={state.ok ? "status" : "alert"} className={`text-sm ${state.ok ? "text-muted" : "text-danger"}`}>{state.message}</p>
      ) : null}
    </form>
  );
}
