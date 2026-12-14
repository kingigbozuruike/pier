"use client";

import { useActionState, useState, type FormEvent } from "react";
import {
  createPackageAction,
  reviewScopeAction,
  savePackageAction,
  startRevisionAction,
  uploadTakeoffAction,
} from "@/app/projects/[projectId]/packages/actions";
import { Callout, Field } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { fileSizeError, TAKEOFF_MAX_BYTES, TAKEOFF_SIZE_ERROR } from "@/server/artifacts/size";
import { CURRENCIES, DELIVERY_BASES } from "@/server/packages/options";

/** Form-level result: conflicts ask for a reload, other failures show the message. */
export function FormMessage({ state }: { state: ActionState }) {
  if (state.ok) {
    return state.message ? (
      <p role="status" className="text-sm font-medium text-emerald-700">
        {state.message}
      </p>
    ) : null;
  }
  if (!state.message) return null;
  return (
    <Callout tone={state.conflict ? "warning" : "danger"} role="alert">
      {state.message}
      {state.conflict ? (
        <>
          {" "}
          <a href="" className="font-medium underline">
            Reload
          </a>
        </>
      ) : null}
    </Callout>
  );
}

export function CreatePackageForm({ projectId }: { projectId: string }) {
  const [state, action, pending] = useActionState(createPackageAction.bind(null, projectId), INITIAL_ACTION_STATE);
  const error = state.fieldErrors?.name;
  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <Field label="Package name" name="name" error={error} hint="A group of materials you source together.">
        <input
          id="name"
          name="name"
          required
          maxLength={200}
          defaultValue={state.values?.name}
          placeholder="e.g. Concrete accessories"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "name-error" : undefined}
          className={`input ${error ? "input-invalid" : ""}`}
        />
      </Field>
      <button type="submit" className="btn btn-primary" disabled={pending}>
        {pending ? "Creating…" : "Create package"}
      </button>
    </form>
  );
}

export interface PackageDetails {
  name: string;
  currency: string | null;
  needBy: string | null;
  deliveryBasis: string | null;
  deliveryLocation: string | null;
  deliveryNotes: string | null;
}

export function PackageDetailsForm({
  projectId,
  packageId,
  expectedVersion,
  details,
}: {
  projectId: string;
  packageId: string;
  expectedVersion: number;
  details: PackageDetails;
}) {
  const [state, action, pending] = useActionState(savePackageAction.bind(null, projectId, packageId), INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  // After a rejected submit show what was typed; otherwise show the saved values.
  const value = (key: keyof PackageDetails) => (state.ok ? undefined : state.values?.[key]) ?? details[key] ?? "";
  const invalid = (key: string) => ({
    "aria-invalid": errors[key] ? (true as const) : undefined,
    "aria-describedby": errors[key] ? `${key}-error` : undefined,
    className: `input ${errors[key] ? "input-invalid" : ""}`,
  });
  return (
    <form action={action} key={expectedVersion} className="space-y-4 px-5 py-4" noValidate>
      <input type="hidden" name="expectedVersion" value={expectedVersion} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Package name" name="name" error={errors.name}>
          <input id="name" name="name" required maxLength={200} defaultValue={value("name")} {...invalid("name")} />
        </Field>
        <Field label="Currency" name="currency" error={errors.currency} hint="Required before review. Quotes are compared in this currency.">
          <select id="currency" name="currency" defaultValue={value("currency")} {...invalid("currency")}>
            <option value="">Not set</option>
            {CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Need-by date" name="needBy" error={errors.needBy} hint="When materials must be on site. Needed before an RFQ is final.">
          <input id="needBy" name="needBy" type="date" defaultValue={value("needBy")} {...invalid("needBy")} />
        </Field>
        <Field label="Delivery basis" name="deliveryBasis" error={errors.deliveryBasis} hint="Needed before an RFQ is final.">
          <select id="deliveryBasis" name="deliveryBasis" defaultValue={value("deliveryBasis")} {...invalid("deliveryBasis")}>
            <option value="">Not set</option>
            {Object.entries(DELIVERY_BASES).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Delivery location" name="deliveryLocation" error={errors.deliveryLocation}>
        <input
          id="deliveryLocation"
          name="deliveryLocation"
          maxLength={500}
          defaultValue={value("deliveryLocation")}
          placeholder="Site address or gate"
          {...invalid("deliveryLocation")}
        />
      </Field>
      <Field label="Delivery notes" name="deliveryNotes" error={errors.deliveryNotes}>
        <textarea
          id="deliveryNotes"
          name="deliveryNotes"
          rows={2}
          maxLength={2000}
          defaultValue={value("deliveryNotes")}
          placeholder="Receiving hours, offloading, access limits"
          {...invalid("deliveryNotes")}
        />
      </Field>
      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Save details"}
        </button>
        <FormMessage state={state} />
      </div>
    </form>
  );
}

export function UploadTakeoffForm({
  projectId,
  packageId,
  tooLarge,
}: {
  projectId: string;
  packageId: string;
  tooLarge: boolean;
}) {
  const [clientError, setClientError] = useState<string>();
  const [state, action, pending] = useActionState(
    uploadTakeoffAction.bind(null, projectId, packageId),
    tooLarge
      ? { ok: false, fieldErrors: { file: TAKEOFF_SIZE_ERROR } }
      : INITIAL_ACTION_STATE,
  );
  const error = clientError ?? state.fieldErrors?.file;
  function validateSize(event: FormEvent<HTMLFormElement>) {
    const file = new FormData(event.currentTarget).get("file");
    const sizeError = file instanceof File ? fileSizeError(file.size, TAKEOFF_MAX_BYTES) : undefined;
    setClientError(sizeError);
    if (sizeError) event.preventDefault();
  }
  return (
    <form action={action} onSubmit={validateSize} className="space-y-3 px-5 py-4" noValidate>
      <Field
        label="Takeoff file"
        name="file"
        error={error}
        hint="CSV, UTF-8, first row as headings. Up to 2 MB and 5,000 rows. You choose which column is which on the next screen."
      >
        <input
          id="file"
          name="file"
          type="file"
          accept=".csv,text/csv"
          required
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "file-error" : undefined}
          className="block w-full text-sm text-slate-700 file:mr-3 file:rounded-md file:border file:border-slate-300 file:bg-white file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-slate-800 hover:file:bg-slate-50"
        />
      </Field>
      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-secondary" disabled={pending}>
          {pending ? "Uploading…" : "Upload takeoff"}
        </button>
        {!error ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}

export function ReviewScopeForm({
  projectId,
  packageId,
  expectedVersion,
  blockers,
  warnings,
  selectedCount,
  excludedCount,
}: {
  projectId: string;
  packageId: string;
  expectedVersion: number;
  blockers: string[];
  warnings: string[];
  selectedCount: number;
  excludedCount: number;
}) {
  const [state, action, pending] = useActionState(reviewScopeAction.bind(null, projectId, packageId), INITIAL_ACTION_STATE);
  const errors = state.fieldErrors ?? {};
  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <input type="hidden" name="expectedVersion" value={expectedVersion} />
      {blockers.length > 0 ? (
        <Callout tone="warning" title="Before you can review">
          <ul className="list-disc pl-5">
            {blockers.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        </Callout>
      ) : (
        <p className="text-sm text-slate-700">
          <strong>{selectedCount}</strong> {selectedCount === 1 ? "line" : "lines"} in scope
          {excludedCount > 0 ? `, ${excludedCount} left out` : ""}. Reviewing locks this scope so every RFQ quotes the same
          thing. To change it later you start a new revision; this one stays as it is.
        </p>
      )}
      {warnings.length > 0 ? (
        <Callout tone="info">
          <ul className="list-disc pl-5">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Callout>
      ) : null}
      <label className="flex items-start gap-2 text-sm text-slate-800">
        <input
          type="checkbox"
          name="okToSource"
          className="mt-0.5 size-4 rounded border-slate-300"
          disabled={blockers.length > 0}
          aria-invalid={errors.okToSource ? true : undefined}
        />
        <span>I have checked the lines in scope and they are ready to send to suppliers for pricing.</span>
      </label>
      {errors.okToSource ? <p className="text-xs font-medium text-red-700">{errors.okToSource}</p> : null}
      <div className="flex items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={pending || blockers.length > 0}>
          {pending ? "Locking…" : "Review and lock scope"}
        </button>
        {state.conflict || (!errors.okToSource && Object.keys(errors).length === 0) ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}

export function StartRevisionButton({ projectId, packageId }: { projectId: string; packageId: string }) {
  const [state, action, pending] = useActionState(startRevisionAction.bind(null, projectId, packageId), INITIAL_ACTION_STATE);
  return (
    <form action={action} className="flex flex-col items-end gap-2">
      <button type="submit" className="btn btn-secondary" disabled={pending}>
        {pending ? "Starting…" : "Start a new revision"}
      </button>
      <FormMessage state={state} />
    </form>
  );
}
