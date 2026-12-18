"use client";

import { useActionState, useEffect, useRef, useState, type ReactNode } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";

export function InquiryApproval({ action, sha256, href, children }: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  sha256: string;
  href: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  return <>
    <button ref={trigger} className="btn btn-primary" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      Review simulated inquiry
    </button>
    {open ? <Confirmation action={action} sha256={sha256} href={href} close={close}>{children}</Confirmation> : null}
  </>;
}

function Confirmation({ action, sha256, href, close, children }: {
  action: (state: ActionState, form: FormData) => Promise<ActionState>; sha256: string;
  href: string; close: () => void; children: ReactNode;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const error = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (state.message) error.current?.focus(); }, [state]);
  useEffect(() => {
    const dialog = form.current?.closest("dialog");
    function trap(event: KeyboardEvent) {
      if (!dialog || event.key !== "Tab") return;
      const controls = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input[type="checkbox"]:not(:disabled)')];
      if (!controls.length) return;
      const first = controls[0];
      const last = controls.at(-1);
      if ((event.shiftKey && (event.target === first || event.target === dialog.querySelector("h2")))
        || (!event.shiftKey && event.target === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    dialog?.addEventListener("keydown", trap);
    return () => dialog?.removeEventListener("keydown", trap);
  }, []);
  return <ReviewDialog title="Review exact inquiry" locked={pending} onClose={close}>
    <form ref={form} action={submit} className="space-y-4 p-5">
      <input type="hidden" name="sha256" value={sha256} />
      {children}
      <Callout tone="info">Approval queues one simulator attempt. No email is delivered.</Callout>
      {state.message ? <div ref={error} tabIndex={-1}><Callout role="alert" tone="warning"
        title={state.conflict ? "This inquiry changed. Review the current version before approving." : undefined}>
        {state.message}
      </Callout></div> : null}
      {!state.conflict ? <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="confirmed" className="size-5 shrink-0 accent-primary" required />
        I reviewed this exact recipient, message, attachments, and source scope.
      </label> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        {state.conflict ? <a className="btn btn-primary" href={href}>Reload inquiry</a>
          : <button className="btn btn-primary" type="submit" disabled={pending}>{pending ? "Recording approval…" : "Approve and queue simulation"}</button>}
        <button className="btn btn-secondary" type="button" disabled={pending} onClick={close}>Cancel</button>
      </div>
    </form>
  </ReviewDialog>;
}
