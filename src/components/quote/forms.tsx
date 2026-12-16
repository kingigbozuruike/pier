"use client";

import { startTransition, useActionState, useState, type FormEvent } from "react";
import {
  recordReplyAction,
  reopenQuoteAction,
  replaceEvidenceAction,
  reviewQuoteAction,
  submitQuoteAction,
  type QuoteRoute,
} from "@/app/projects/[projectId]/packages/[packageId]/rfqs/[rfqId]/quotes/actions";
import { FormMessage } from "@/components/package/forms";
import { Field } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";

/**
 * Submits without React's automatic form reset, which would snap controlled selects and radios back to
 * their first-render values and hide what the buyer typed after a rejected save.
 */
export function keepInputs(action: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => action(formData));
  };
}

const pad = (n: number) => String(n).padStart(2, "0");
const localNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function ErrorText({ id, children }: { id: string; children?: string }) {
  return children ? (
    <p id={id} className="mt-1 text-xs font-medium text-danger">
      {children}
    </p>
  ) : null;
}

/** Where the quote comes from. Used when recording a reply and when replacing evidence. */
function EvidenceFields({ errors, idPrefix }: { errors: Record<string, string>; idPrefix: string }) {
  const [kind, setKind] = useState("artifact");
  const options = [
    ["artifact", "A file the supplier sent (PDF, PNG or JPEG)"],
    ["pasted_excerpt", "Text pasted from the supplier's email"],
    ["human_entry", "Told to me directly, for example by phone"],
  ] as const;
  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-divider bg-canvas px-3 pb-3" aria-describedby={errors.sourceKind ? `${idPrefix}-source-kind-error` : undefined}>
      <legend className="px-1 text-sm font-semibold text-fg">Where does the quote come from?</legend>
      <div className="space-y-2 pt-2">
        {options.map(([value, label]) => (
          <label key={value} className="flex items-start gap-2 text-sm text-fg">
            <input type="radio" name="sourceKind" value={value} checked={kind === value} onChange={() => setKind(value)} className="mt-0.5 size-4 shrink-0 accent-primary" />
            {label}
          </label>
        ))}
      </div>
      {errors.sourceKind ? <p id={`${idPrefix}-source-kind-error`} className="text-xs font-medium text-danger">{errors.sourceKind}</p> : null}
      {kind === "artifact" ? (
        <Field
          label="Quote file"
          name={`${idPrefix}-file`}
          error={errors.file}
          hint="Up to 10 MB. Stored privately as sent; Pier does not read values out of it."
        >
          <input
            id={`${idPrefix}-file`}
            name="file"
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
            aria-invalid={errors.file ? true : undefined}
            aria-describedby={`${idPrefix}-file-${errors.file ? "error" : "hint"}`}
            className="block w-full rounded-lg border border-control bg-panel text-sm text-fg aria-invalid:border-danger file:mr-3 file:border-0 file:border-r file:border-control file:bg-rail file:px-3 file:py-2 file:font-medium file:text-fg hover:file:bg-hover"
          />
        </Field>
      ) : null}
      {kind === "pasted_excerpt" ? (
        <Field label="Pasted text" name={`${idPrefix}-excerpt`} error={errors.pastedExcerpt}>
          <textarea
            id={`${idPrefix}-excerpt`}
            name="pastedExcerpt"
            rows={6}
            maxLength={20000}
            aria-invalid={errors.pastedExcerpt ? true : undefined}
            aria-describedby={errors.pastedExcerpt ? `${idPrefix}-excerpt-error` : undefined}
            className={`input font-mono text-[13px] ${errors.pastedExcerpt ? "input-invalid" : ""}`}
          />
        </Field>
      ) : null}
      <Field label={kind === "human_entry" ? "Source note" : "Source note (optional)"} name={`${idPrefix}-ref`} error={errors.sourceRef}>
        <input
          id={`${idPrefix}-ref`}
          name="sourceRef"
          maxLength={200}
          placeholder={kind === "human_entry" ? "Phone call with Priya Nair, 14 Dec" : "Email from Priya Nair, 14 Dec"}
          aria-invalid={errors.sourceRef ? true : undefined}
          aria-describedby={errors.sourceRef ? `${idPrefix}-ref-error` : undefined}
          className={`input ${errors.sourceRef ? "input-invalid" : ""}`}
        />
      </Field>
    </fieldset>
  );
}

export function CaptureCorrelatedReplyForm({ evidence, capture }: {
  evidence: { id: string; filename: string }[];
  capture: (state: ActionState, data: FormData) => Promise<ActionState>;
}) {
  const [state, action, pending] = useActionState(capture, INITIAL_ACTION_STATE);
  return (
    <form action={action} className="mt-2 flex flex-wrap items-center gap-2">
      {evidence.length === 1 ? <input type="hidden" name="artifactId" value={evidence[0]!.id} /> : (
        <select name="artifactId" aria-label="Retained quote evidence" className="input">
          {evidence.map((item) => <option key={item.id} value={item.id}>{item.filename}</option>)}
        </select>
      )}
      <button type="submit" className="btn btn-secondary" disabled={pending}>Enter quote from retained reply</button>
      <FormMessage state={state} />
    </form>
  );
}

export function RecordReplyForm({ route, hasEarlierQuote, openQuote }: { route: QuoteRoute; hasEarlierQuote: boolean; openQuote: boolean }) {
  const [state, action, pending] = useActionState(recordReplyAction.bind(null, route), INITIAL_ACTION_STATE);
  const [status, setStatus] = useState(openQuote ? "declined" : "received");
  const [local, setLocal] = useState("");
  const [note, setNote] = useState("");
  const parsed = local ? new Date(local) : null;
  const iso = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : "";
  const errors = state.fieldErrors ?? {};
  return (
    <form onSubmit={keepInputs(action)} className="@container min-w-0 space-y-4 px-4 py-4 sm:px-5" aria-labelledby="record-reply-title" noValidate>
      <h3 id="record-reply-title" className="text-sm font-semibold text-fg">Record a reply</h3>
      <input type="hidden" name="repliedAt" value={iso} />
      <div className="grid gap-4 @min-[36rem]:grid-cols-2">
        <Field label="What did the supplier reply?" name="reply-status" error={errors.status}>
          <select
            id="reply-status"
            name="status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            aria-invalid={errors.status ? true : undefined}
            aria-describedby={errors.status ? "reply-status-error" : undefined}
            className={`input ${errors.status ? "input-invalid" : ""}`}
          >
            <option value="received" disabled={openQuote}>
              Sent a quote{openQuote ? " (finish the open quote first)" : ""}
            </option>
            <option value="declined">Declined to quote</option>
            <option value="no_bid">No bid</option>
          </select>
        </Field>
        <Field label="When did they reply?" name="reply-at" error={errors.repliedAt}>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="reply-at"
              type="datetime-local"
              value={local}
              onChange={(e) => setLocal(e.target.value)}
              aria-invalid={errors.repliedAt ? true : undefined}
              aria-describedby={errors.repliedAt ? "reply-at-error" : undefined}
              className={`input min-w-0 flex-1 basis-52 ${errors.repliedAt ? "input-invalid" : ""}`}
            />
            <button type="button" className="btn btn-ghost btn-sm whitespace-nowrap" onClick={() => setLocal(localNow())}>
              Just now
            </button>
          </div>
        </Field>
      </div>
      <Field label="Note (optional)" name="reply-note" error={errors.note}>
        <input
          id="reply-note"
          name="note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={2000}
          aria-invalid={errors.note ? true : undefined}
          aria-describedby={errors.note ? "reply-note-error" : undefined}
          className={`input ${errors.note ? "input-invalid" : ""}`}
        />
      </Field>
      {status === "received" ? (
        <>
          <EvidenceFields errors={errors} idPrefix="reply" />
          {hasEarlierQuote ? (
            <label className="flex items-start gap-2 text-sm text-fg">
              <input type="checkbox" name="copyPrevious" defaultChecked className="mt-0.5 size-4 shrink-0 accent-primary" />
              <span>Start from the values of the previous quote revision, so only what changed needs retyping.</span>
            </label>
          ) : null}
        </>
      ) : null}
      <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Recording…" : status === "received" ? "Record reply and enter quote" : "Record reply"}
        </button>
        {Object.keys(errors).length === 0 ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}

export function ReplaceEvidenceForm({ route, quoteId, version }: { route: QuoteRoute; quoteId: string; version: number }) {
  const [state, action, pending] = useActionState(replaceEvidenceAction.bind(null, route, quoteId), INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  return (
    <form onSubmit={keepInputs(action)} className="space-y-4" noValidate>
      <input type="hidden" name="expectedVersion" value={version} />
      <EvidenceFields errors={errors} idPrefix="replace" />
      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-secondary btn-sm" disabled={pending}>
          {pending ? "Replacing…" : "Replace evidence"}
        </button>
        {Object.keys(errors).length === 0 ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}

function VersionButton({
  action: serverAction,
  version,
  label,
  pendingLabel,
  className = "btn btn-secondary",
  disabled,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  version: number;
  label: string;
  pendingLabel: string;
  className?: string;
  disabled?: boolean;
}) {
  const [state, action, pending] = useActionState(serverAction, INITIAL_ACTION_STATE);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="expectedVersion" value={version} />
      <button type="submit" className={className} disabled={pending || disabled}>
        {pending ? pendingLabel : label}
      </button>
      <FormMessage state={state} />
    </form>
  );
}

export function SubmitForReviewButton({ route, quoteId, version, disabled }: { route: QuoteRoute; quoteId: string; version: number; disabled: boolean }) {
  return (
    <VersionButton
      action={submitQuoteAction.bind(null, route, quoteId)}
      version={version}
      label="Send for review"
      pendingLabel="Sending…"
      className="btn btn-primary"
      disabled={disabled}
    />
  );
}

export function ReopenQuoteButton({ route, quoteId, version }: { route: QuoteRoute; quoteId: string; version: number }) {
  return <VersionButton action={reopenQuoteAction.bind(null, route, quoteId)} version={version} label="Reopen to edit" pendingLabel="Reopening…" />;
}

export function ReviewQuoteForm({
  route,
  quoteId,
  version,
  hasDiscrepancies,
  replacesRevisionNo,
}: {
  route: QuoteRoute;
  quoteId: string;
  version: number;
  hasDiscrepancies: boolean;
  replacesRevisionNo: number | null;
}) {
  const [state, action, pending] = useActionState(reviewQuoteAction.bind(null, route, quoteId), INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  return (
    <form onSubmit={keepInputs(action)} className="space-y-4 p-4 sm:p-5" noValidate>
      <input type="hidden" name="expectedVersion" value={version} />
      <div className="space-y-3 rounded-lg border border-divider bg-canvas p-3">
        <label className="flex cursor-pointer items-start gap-3 text-sm text-fg">
          <input
            type="checkbox"
            name="confirmed"
            className="mt-0.5 size-4 shrink-0 accent-primary"
            aria-invalid={errors.confirmed ? true : undefined}
            aria-describedby={errors.confirmed ? "quote-review-confirmed-error" : undefined}
          />
          <span>I checked these values against the supplier&apos;s quote.</span>
        </label>
        <ErrorText id="quote-review-confirmed-error">{errors.confirmed}</ErrorText>
        {hasDiscrepancies ? (
          <>
            <label className="flex cursor-pointer items-start gap-3 border-t border-divider pt-3 text-sm text-fg">
              <input
                type="checkbox"
                name="discrepanciesAcknowledged"
                className="mt-0.5 size-4 shrink-0 accent-primary"
                aria-invalid={errors.discrepanciesAcknowledged ? true : undefined}
                aria-describedby={errors.discrepanciesAcknowledged ? "quote-review-discrepancies-error" : undefined}
              />
              <span>I have seen the differences between the quoted and computed amounts listed above. Both figures are kept.</span>
            </label>
            <ErrorText id="quote-review-discrepancies-error">{errors.discrepanciesAcknowledged}</ErrorText>
          </>
        ) : null}
      </div>
      <p className="text-sm text-muted">
        Marking it reviewed locks this revision and makes it the quote used for comparison
        {replacesRevisionNo ? `, replacing revision ${replacesRevisionNo}, which is kept as superseded` : ""}. It does not accept the quote or
        commit you to buy.
      </p>
      <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Mark as reviewed"}
        </button>
        {Object.keys(errors).length === 0 ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}
