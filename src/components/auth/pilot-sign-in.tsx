"use client";

import { useActionState } from "react";
import { Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";

/**
 * One-time pairing code form for the dedicated local pilot. The code is typed by the operator from
 * the protected local file; it is never in this page's URL, its markup or the action's result.
 */
export function PilotSignIn({
  action,
  origin,
}: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  origin: string;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  return (
    <form action={submit} className="w-full space-y-3 text-left">
      <div>
        <label htmlFor="pilot-pairing-code" className="mb-1 block text-xs font-medium text-muted">
          One-time pairing code
        </label>
        <input
          id="pilot-pairing-code"
          name="code"
          type="text"
          required
          maxLength={64}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          className="input font-mono tracking-wider"
          placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
        />
      </div>
      {state.message ? (
        <Callout role="alert" tone="danger">
          {state.message}
        </Callout>
      ) : null}
      <button type="submit" className="btn btn-primary w-full" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
      <p className="text-xs text-muted">
        Only {origin} accepts this sign-in, and only the exact current pilot mailbox owner can use it. The code
        expires in ten minutes and works once.
      </p>
    </form>
  );
}
