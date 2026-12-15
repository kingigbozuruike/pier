"use client";

import Link from "next/link";
import { Copy, Download } from "lucide-react";
import { useActionState, useState } from "react";
import {
  attestSentAction,
  createRfqAction,
  finaliseRfqAction,
  recordRfqCopiedAction,
  reopenRfqAction,
  saveRfqDraftAction,
  startRfqRevisionAction,
  updateRfqScopeAction,
  type RfqRoute,
} from "@/app/projects/[projectId]/packages/[packageId]/rfqs/actions";
import { FormMessage } from "@/components/package/forms";
import { Field } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import { DELIVERY_BASES } from "@/server/packages/options";
import type { RfqView } from "@/server/rfqs/service";

export function CreateRfqForm({
  projectId,
  packageId,
  suppliers,
}: {
  projectId: string;
  packageId: string;
  suppliers: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(createRfqAction.bind(null, projectId, packageId), INITIAL_ACTION_STATE);
  const error = state.fieldErrors?.supplierId;
  return (
    <form action={action} className="flex flex-wrap items-end gap-3 px-5 py-4" noValidate>
      <div className="min-w-64 flex-1">
        <label htmlFor="supplierId" className="label">
          Add a supplier to quote this package
        </label>
        <select
          id="supplierId"
          name="supplierId"
          defaultValue=""
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "supplierId-error" : undefined}
          className={`input ${error ? "input-invalid" : ""}`}
        >
          <option value="">Choose a supplier</option>
          {suppliers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <button type="submit" className="btn btn-secondary" disabled={pending}>
        {pending ? "Starting…" : "Start RFQ draft"}
      </button>
      <div className="basis-full">
        {error ? <p id="supplierId-error" role="alert" className="text-xs font-medium text-danger">{error}</p> : <FormMessage state={state} />}
      </div>
    </form>
  );
}

function Hidden({ view }: { view: RfqView }) {
  return (
    <>
      <input type="hidden" name="revisionNo" value={view.revision.revisionNo} />
      <input type="hidden" name="expectedVersion" value={view.revision.lockVersion} />
    </>
  );
}

export function RfqDraftForm({ route, view }: { route: RfqRoute; view: RfqView }) {
  const [state, action, pending] = useActionState(saveRfqDraftAction.bind(null, route), INITIAL_ACTION_STATE);
  const rev = view.revision;
  // Held in state so a rejected save keeps the buyer's selection instead of resetting to the saved one.
  const [requested, setRequested] = useState(() => new Set(view.lines.filter((l) => l.included).map((l) => l.takeoffLineId)));
  const toggle = (id: string, on: boolean) =>
    setRequested((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  // Show what is missing next to the field; a rejected save shows its own errors instead.
  const errors = !state.ok && state.fieldErrors && Object.keys(state.fieldErrors).length > 0 ? state.fieldErrors : view.blockers;
  const kept = state.ok ? undefined : state.values;
  const value = (key: "contactId" | "needBy" | "deliveryBasis" | "deliveryLocation" | "deliveryNotes" | "respondBy" | "buyerNote") =>
    kept?.[key] ?? rev[key] ?? "";
  const attrs = (key: string) => ({
    "aria-invalid": errors[key] ? (true as const) : undefined,
    "aria-describedby": errors[key]
      ? `${key}-error`
      : (key === "contactId" && view.contacts.length > 0) || key === "respondBy" || key === "buyerNote"
        ? `${key}-hint`
        : undefined,
    className: `input ${errors[key] ? "input-invalid" : ""}`,
  });
  return (
    <form action={action} className="@container space-y-5 px-4 py-4 sm:px-5" noValidate>
      <Hidden view={view} />
      <div className="grid gap-4 @min-[28rem]:grid-cols-2">
        <Field
          label="Send to"
          name="contactId"
          error={errors.contactId}
          hint={view.contacts.length === 0 ? undefined : "The one person this RFQ is addressed to."}
        >
          <select id="contactId" name="contactId" defaultValue={value("contactId")} {...attrs("contactId")}>
            <option value="">Choose a contact</option>
            {view.contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · {c.email}
                {c.archived ? " (archived)" : ""}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reply requested by" name="respondBy" error={errors.respondBy} hint="Optional.">
          <input id="respondBy" name="respondBy" type="date" defaultValue={value("respondBy")} {...attrs("respondBy")} />
        </Field>
        <Field label="Need-by date" name="needBy" error={errors.needBy}>
          <input id="needBy" name="needBy" type="date" defaultValue={value("needBy")} {...attrs("needBy")} />
        </Field>
        <Field label="Delivery basis" name="deliveryBasis" error={errors.deliveryBasis}>
          <select id="deliveryBasis" name="deliveryBasis" defaultValue={value("deliveryBasis")} {...attrs("deliveryBasis")}>
            <option value="">Not set</option>
            {Object.entries(DELIVERY_BASES).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {view.contacts.length === 0 ? (
        <p className="text-sm text-muted">
          {view.supplier.name} has no contacts.{" "}
          <Link href="/suppliers" className="font-medium text-fg underline underline-offset-4">
            Add one under Suppliers
          </Link>
          , then come back.
        </p>
      ) : null}
      <Field label="Delivery location" name="deliveryLocation" error={errors.deliveryLocation}>
        <input id="deliveryLocation" name="deliveryLocation" maxLength={500} defaultValue={value("deliveryLocation")} {...attrs("deliveryLocation")} />
      </Field>
      <Field label="Delivery notes" name="deliveryNotes" error={errors.deliveryNotes}>
        <textarea id="deliveryNotes" name="deliveryNotes" rows={2} maxLength={2000} defaultValue={value("deliveryNotes")} {...attrs("deliveryNotes")} />
      </Field>
      <Field
        label="Note to this supplier"
        name="buyerNote"
        error={errors.buyerNote}
        hint="Optional. Appears near the top of the RFQ. Do not include other suppliers' names or prices."
      >
        <textarea id="buyerNote" name="buyerNote" rows={3} maxLength={2000} defaultValue={value("buyerNote")} {...attrs("buyerNote")} />
      </Field>

      <fieldset className="min-w-0 border-t border-divider pt-3" aria-describedby={errors.lines ? "rfq-lines-hint lines-error" : "rfq-lines-hint"}>
        <legend className="label">Lines to request from {view.supplier.name}</legend>
        <p id="rfq-lines-hint" className="mb-2 text-xs text-muted">
          From reviewed scope revision {rev.packageRevisionNo}. Untick anything this supplier does not carry.
        </p>
        {errors.lines ? (
          <p id="lines-error" className="mb-2 text-xs font-medium text-danger">
            {errors.lines}
          </p>
        ) : null}
        <div role="region" aria-label="Request line items" tabIndex={0} className="overflow-x-auto rounded-lg border border-divider focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
          <table className="table-base">
            <thead>
              <tr>
                <th scope="col" className="w-10">
                  <span className="sr-only">Request</span>
                </th>
                <th scope="col" className="w-10">
                  #
                </th>
                <th scope="col">Item</th>
                <th scope="col">Description</th>
                <th scope="col">Spec</th>
                <th scope="col" className="num">
                  Qty
                </th>
                <th scope="col">Unit</th>
              </tr>
            </thead>
            <tbody>
              {view.lines.map((line) => (
                <tr key={line.takeoffLineId}>
                  <td>
                    <input
                      type="checkbox"
                      name="lineId"
                      value={line.takeoffLineId}
                      checked={requested.has(line.takeoffLineId)}
                      onChange={(e) => toggle(line.takeoffLineId, e.target.checked)}
                      aria-label={`Request line ${line.position}: ${line.description}`}
                      className="size-4 accent-primary"
                    />
                  </td>
                  <td className="tabular-nums">{line.position}</td>
                  <td>{line.itemRef}</td>
                  <td>{line.description}</td>
                  <td>{line.spec}</td>
                  <td className="num">{line.quantity}</td>
                  <td>{line.unit}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Save draft"}
        </button>
        {state.ok && state.message ? (
          <p role="status" className="text-sm font-medium text-success">{state.message}</p>
        ) : (
          <FormMessage state={state.ok || state.conflict || !state.fieldErrors || Object.keys(state.fieldErrors).length === 0 ? state : { ok: false, message: "Check the highlighted fields" }} />
        )}
      </div>
    </form>
  );
}

function VersionedButton({
  action: serverAction,
  view,
  label,
  pendingLabel,
  className = "btn btn-secondary",
  disabled,
}: {
  action: (prev: typeof INITIAL_ACTION_STATE, formData: FormData) => Promise<typeof INITIAL_ACTION_STATE>;
  view: RfqView;
  label: string;
  pendingLabel: string;
  className?: string;
  disabled?: boolean;
}) {
  const [state, action, pending] = useActionState(serverAction, INITIAL_ACTION_STATE);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <Hidden view={view} />
      <button type="submit" className={className} disabled={pending || disabled}>
        {pending ? pendingLabel : label}
      </button>
      <FormMessage state={state} />
    </form>
  );
}

export function FinaliseButton({ route, view }: { route: RfqRoute; view: RfqView }) {
  return (
    <VersionedButton
      action={finaliseRfqAction.bind(null, route)}
      view={view}
      label="Finalise wording"
      pendingLabel="Finalising…"
      className="btn btn-primary"
      disabled={Object.keys(view.blockers).length > 0}
    />
  );
}

export function ReopenButton({ route, view }: { route: RfqRoute; view: RfqView }) {
  return <VersionedButton action={reopenRfqAction.bind(null, route)} view={view} label="Reopen to edit" pendingLabel="Reopening…" />;
}

export function UpdateScopeButton({ route, view }: { route: RfqRoute; view: RfqView }) {
  return (
    <VersionedButton
      action={updateRfqScopeAction.bind(null, route)}
      view={view}
      label={`Update to scope revision ${view.latestReviewedPackageRevisionNo}`}
      pendingLabel="Updating…"
    />
  );
}

export function StartRfqRevisionButton({ route }: { route: RfqRoute }) {
  const [state, action, pending] = useActionState(startRfqRevisionAction.bind(null, route), INITIAL_ACTION_STATE);
  return (
    <form action={action} className="flex flex-col items-end gap-2">
      <button type="submit" className="btn btn-secondary" disabled={pending}>
        {pending ? "Starting…" : "Start a new revision"}
      </button>
      <FormMessage state={state} />
    </form>
  );
}

export function CopyDownload({ rfqId, revisionNo, text, downloadHref }: { rfqId: string; revisionNo: number; text: string; downloadHref: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
      void recordRfqCopiedAction(rfqId, revisionNo);
    } catch {
      setStatus("failed");
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="btn btn-primary" onClick={copy}>
        <Copy aria-hidden="true" className="size-4" />
        Copy text
      </button>
      <a href={downloadHref} className="btn btn-secondary">
        <Download aria-hidden="true" className="size-4" />
        Download .txt
      </a>
      <span role="status" className={status === "idle" ? "sr-only" : "basis-full text-sm"}>
        {status === "copied" ? <span className="font-medium text-success">Copied. Paste it into your own email.</span> : null}
        {status === "failed" ? (
          <span className="text-warning">Your browser blocked copying. Select the text below and copy it, or download it.</span>
        ) : null}
      </span>
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const localNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function MarkSentForm({ route, view }: { route: RfqRoute; view: RfqView }) {
  const [state, action, pending] = useActionState(attestSentAction.bind(null, route), INITIAL_ACTION_STATE);
  // The buyer enters their local time; the server stores the instant in UTC.
  const [local, setLocal] = useState("");
  const parsed = local ? new Date(local) : null;
  const iso = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : "";
  const errors = state.fieldErrors ?? {};
  const to = view.output ? `${view.output.recipientName} <${view.output.recipientEmail}>` : "";
  return (
    <form action={action} className="space-y-4 px-4 py-4 sm:px-5" noValidate>
      <Hidden view={view} />
      <input type="hidden" name="sentAt" value={iso} />
      <Field label="When did you send it?" name="sentAtLocal" error={errors.sentAt} hint="In your local time.">
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="sentAtLocal"
            type="datetime-local"
            value={local}
            onChange={(e) => setLocal(e.target.value)}
            aria-invalid={errors.sentAt ? true : undefined}
            aria-describedby={errors.sentAt ? "sentAtLocal-error" : "sentAtLocal-hint"}
            className={`input min-w-0 max-w-xs flex-1 basis-44 ${errors.sentAt ? "input-invalid" : ""}`}
          />
          <button type="button" className="btn btn-ghost btn-sm shrink-0" onClick={() => setLocal(localNow())}>
            Just now
          </button>
        </div>
      </Field>
      <div className="rounded-lg border border-divider bg-canvas px-3 py-3">
        <label className="flex items-start gap-2 text-sm text-fg">
          <input type="checkbox" name="confirmed" className="mt-0.5 size-4 shrink-0 accent-primary" aria-invalid={errors.confirmed ? true : undefined} aria-describedby={errors.confirmed ? "sent-confirmed-error" : undefined} />
          <span className="min-w-0 wrap-break-word">
            I sent this exact wording to <strong>{to}</strong> from my own email.
          </span>
        </label>
        {errors.confirmed ? <p id="sent-confirmed-error" className="mt-2 text-xs font-medium text-danger">{errors.confirmed}</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Recording…" : "Mark as sent"}
        </button>
        {Object.keys(errors).length === 0 ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}
