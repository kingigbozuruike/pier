"use client";

import { useActionState, useState } from "react";
import {
  approveProject, editInquiryAction, rejectInquiryAction, rejectProject, retryReading, sendInquiryAction,
  sendQuestionAction,
} from "@/app/live-pilot/actions";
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


/**
 * The three things a person can do with one prepared inquiry: approve the exact message and send it,
 * change its wording first, or decline it. Editing re-pins the message, so the approval a send records
 * is the approval of the words on screen.
 */
export function InquiryActions({ inquiryId, bodyText }: { inquiryId: string; bodyText: string }) {
  const [state, send, sending] = useActionState(sendInquiryAction, INITIAL_ACTION_STATE);
  const [editState, edit, editing] = useActionState(editInquiryAction, INITIAL_ACTION_STATE);
  const [, reject, rejecting] = useActionState(rejectInquiryAction, INITIAL_ACTION_STATE);
  const [open, setOpen] = useState(false);
  const busy = sending || rejecting || editing;
  return (
    <div className="space-y-2">
      {state.message ? (
        <p role={state.ok ? "status" : "alert"} className={state.ok ? "text-sm text-muted" : "text-sm font-medium text-danger"}>
          {state.message}
        </p>
      ) : null}
      {editState.message ? <p role="alert" className="text-sm font-medium text-danger">{editState.message}</p> : null}
      {open ? (
        <form action={edit} className="space-y-2" onSubmit={() => setOpen(false)}>
          <input type="hidden" name="inquiryId" value={inquiryId} />
          <textarea name="bodyText" defaultValue={bodyText} rows={10} aria-label="Message"
            className="w-full rounded-md border border-divider bg-canvas p-3 font-mono text-xs text-fg" />
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="btn btn-primary" disabled={busy}>{pilotCopy.save}</button>
            <button type="button" className="btn btn-secondary" onClick={() => setOpen(false)}>
              {pilotCopy.work.cancel}
            </button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <form action={send}>
            <input type="hidden" name="inquiryId" value={inquiryId} />
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {sending ? pilotCopy.work.sending : pilotCopy.work.approveAndSend}
            </button>
          </form>
          <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)} disabled={busy}>
            {pilotCopy.work.edit}
          </button>
          <form action={reject}>
            <input type="hidden" name="inquiryId" value={inquiryId} />
            <button type="submit" className="btn btn-secondary" disabled={busy}>{pilotCopy.work.reject}</button>
          </form>
        </div>
      )}
    </div>
  );
}

/** Approve the one question Pier prepared and send it. */
export function ApproveQuestion({ followupId }: { followupId: string }) {
  const [state, send, sending] = useActionState(sendQuestionAction, INITIAL_ACTION_STATE);
  return (
    <div className="space-y-2">
      {state.message ? (
        <p role={state.ok ? "status" : "alert"} className={state.ok ? "text-sm text-muted" : "text-sm font-medium text-danger"}>
          {state.message}
        </p>
      ) : null}
      <form action={send}>
        <input type="hidden" name="followupId" value={followupId} />
        <button type="submit" className="btn btn-primary" disabled={sending}>
          {sending ? pilotCopy.work.sending : pilotCopy.work.approveAndSend}
        </button>
      </form>
    </div>
  );
}
