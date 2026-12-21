"use client";

import { useActionState } from "react";
import { approveProject, rejectProject, retryReading } from "@/app/live-pilot/actions";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import { pilotCopy } from "@/server/live-pilot/copy";

/**
 * Two buttons on the notice, and the one sentence a refusal needs. A person either approves what Pier
 * read or says it is not their project; there is no third step and nothing to fill in.
 */
export function NoticeActions({ intakeId }: { intakeId: string }) {
  const [state, approve, approving] = useActionState(approveProject, INITIAL_ACTION_STATE);
  const [, reject, rejecting] = useActionState(rejectProject, INITIAL_ACTION_STATE);
  const busy = approving || rejecting;
  return (
    <div className="space-y-3">
      {state.message ? <p role="alert" className="text-sm font-medium text-danger">{state.message}</p> : null}
      <div className="flex flex-wrap gap-2">
        <form action={approve}>
          <input type="hidden" name="intakeId" value={intakeId} />
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {approving ? "Approving…" : pilotCopy.approve}
          </button>
        </form>
        <form action={reject}>
          <input type="hidden" name="intakeId" value={intakeId} />
          <button type="submit" className="btn btn-secondary" disabled={busy}>
            {rejecting ? "Rejecting…" : pilotCopy.reject}
          </button>
        </form>
      </div>
    </div>
  );
}

export function RetryReading({ messageRef }: { messageRef: string }) {
  const [state, retry, pending] = useActionState(retryReading, INITIAL_ACTION_STATE);
  return (
    <div className="space-y-3">
      {state.message ? <p role="alert" className="text-sm font-medium text-danger">{state.message}</p> : null}
      <form action={retry}>
        <input type="hidden" name="ref" value={messageRef} />
        <button type="submit" className="btn btn-secondary" disabled={pending}>
          {pending ? "Trying…" : pilotCopy.tryAgain}
        </button>
      </form>
    </div>
  );
}
