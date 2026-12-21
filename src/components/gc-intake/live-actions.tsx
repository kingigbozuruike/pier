"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { ReviewDialog } from "@/components/sourcing/review-dialog";
import { Badge, Callout } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";

export interface LiveDraft {
  kind: "inquiry" | "followup";
  refId: string;
  sha256: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain" | "thread_mismatch" | "expired";
  recipient: string;
  subject: string;
  body: string;
  pinned: string;
  receipt?: string | null;
  /** The exact documents the approved message carries; empty when it is text only. */
  attachments?: string[];
}

export interface LiveActionPolicyView {
  approve: boolean;
  send: boolean;
  interpret: boolean;
  attachments: boolean;
  /** With attachments on, the document reader classifies each one. */
  documents: boolean;
  reason: string;
  modelReason: string;
}

export function LiveDraftActions({ draft, policy, approve, send }: {
  draft: LiveDraft; policy: LiveActionPolicyView;
  approve: (state: ActionState, form: FormData) => Promise<ActionState>;
  send: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [mode, setMode] = useState<"approve" | "send" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = draft.kind === "inquiry" ? "inquiry" : "follow-up";
  const close = () => {
    setMode(null);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  if (draft.status === "provider_accepted") {
    return <p className="text-sm"><Badge tone="info">Sent and recorded</Badge>
      <span className="ml-2 text-xs text-muted">Receipt <code className="break-all">{draft.receipt ?? "recorded"}</code></span></p>;
  }
  if (draft.status === "expired") {
    return <p className="text-sm"><Badge tone="neutral">Expired</Badge>
      <span className="ml-2 text-xs text-muted">
        The pilot rows behind this package were deleted, so the exact message, recipient and forecast are no longer kept.
        Nothing can be approved, sent or exported.
      </span></p>;
  }
  if (draft.status === "sending") {
    return <p className="text-sm"><Badge tone="warning">Attempt in progress</Badge>
      <span className="ml-2 text-xs text-muted">An attempt is in flight. Do not resend; refresh the workspace for the result.</span></p>;
  }
  if (draft.status === "uncertain" || draft.status === "thread_mismatch") {
    return <p className="text-sm"><Badge tone="danger">Delivery unknown</Badge>
      <span className="ml-2 text-xs text-muted">
        {draft.status === "thread_mismatch" ? "Gmail accepted it on a different thread. " : "The provider outcome is not definitive. "}
        Do not resend; check the pilot mailbox Sent copy.
      </span></p>;
  }
  if (draft.status === "draft") {
    return <>
      <button ref={trigger} type="button" className="btn btn-primary" aria-haspopup="dialog"
        disabled={!policy.approve} onClick={() => setMode("approve")}>
        Review exact {label}
      </button>
      {mode === "approve" ? <LiveDialog mode="approve" draft={draft} action={approve} close={close} /> : null}
    </>;
  }
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <button ref={trigger} type="button" className="btn btn-primary" aria-haspopup="dialog"
        disabled={!policy.send} onClick={() => setMode("send")}>
        Send live now
      </button>
      {!policy.send ? <Badge tone="neutral">Approved — not sent</Badge> : null}
    </div>
    {mode === "send" ? <LiveDialog mode="send" draft={draft} action={send} close={close} /> : null}
  </>;
}

function LiveDialog({ mode, draft, action, close }: {
  mode: "approve" | "send"; draft: LiveDraft; close: () => void;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const error = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.message) error.current?.focus();
    if (state.ok) close();
  }, [state, close]);
  const label = draft.kind === "inquiry" ? "inquiry" : "follow-up";
  return <ReviewDialog title={mode === "approve" ? `Review exact ${label}` : `Send live ${label === "inquiry" ? "inquiry" : "follow-up"}`} locked={pending} onClose={close}>
    <form action={submit} className="space-y-4 p-5">
      <input type="hidden" name="kind" value={draft.kind} />
      <input type="hidden" name="refId" value={draft.refId} />
      <input type="hidden" name="sha256" value={draft.sha256} />
      <dl className="grid gap-3 text-sm">
        <div><dt className="text-xs text-muted">Recipient</dt><dd className="wrap-anywhere font-medium">{draft.recipient}</dd></div>
        <div><dt className="text-xs text-muted">Subject</dt><dd className="wrap-anywhere font-medium">{draft.subject}</dd></div>
        <div><dt className="text-xs text-muted">Body</dt>
          <dd className="mt-1 whitespace-pre-wrap wrap-anywhere rounded bg-rail p-3 text-xs">{draft.body}</dd></div>
        <div><dt className="text-xs text-muted">Attachments</dt>
          <dd>{draft.attachments?.length ? <ul className="space-y-0.5 text-xs">
            {draft.attachments.map((name) => <li key={name} className="wrap-anywhere">{name}</li>)}
          </ul> : "None"}</dd></div>
        <div><dt className="text-xs text-muted">Pinned basis</dt><dd className="wrap-anywhere">{draft.pinned}</dd></div>
        <div><dt className="text-xs text-muted">Transport mode</dt><dd><Badge tone="warning">Live — real email</Badge></dd></div>
      </dl>
      {mode === "approve" ? <Callout tone="info">Approval writes the exact digest to the pilot store. Nothing is sent; sending is a separate action.</Callout>
        : <Callout tone="warning" title="This sends a real email now">
          The pilot mailbox sends this exact message to the recipient above. Approval is authority to communicate only — not to award,
          release materials or approve design. The send rechecks the digest, recipient, thread, pinned basis and retention lease first;
          if any recheck fails nothing is sent, the attempt is recorded as uncertain, and it is never resent automatically.
        </Callout>}
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="confirmed" value="on" className="size-5 shrink-0 accent-primary" required />
        I reviewed this exact recipient, subject, body, attachments and pinned basis.
      </label>
      {state.message && !state.ok ? <div ref={error} tabIndex={-1}><Callout role="alert" tone={state.conflict ? "warning" : "danger"}>{state.message}</Callout></div> : null}
      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Recording…" : mode === "approve" ? `Approve exact ${label}` : "Send live now"}
        </button>
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={close}>Cancel</button>
      </div>
    </form>
  </ReviewDialog>;
}
