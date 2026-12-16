"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FormMessage } from "@/components/package/forms";
import { Field } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import { CURRENCIES, DELIVERY_BASES } from "@/server/packages/options";

type Action = (previous: ActionState, data: FormData) => Promise<ActionState>;

/** Focused, visible time with a 30-second idle cutoff; no background/wait time. */
function useActiveTime() {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let total = 0;
    let last = performance.now();
    let lastActivity = last;
    let active = document.hasFocus() && !document.hidden;
    const tick = () => {
      const now = performance.now();
      if (active) total += Math.max(0, Math.min(now, lastActivity + 30_000) - last);
      last = now;
      if (input.current) input.current.value = String(Math.round(total));
    };
    const activity = () => { tick(); lastActivity = performance.now(); };
    const visibility = () => { tick(); active = document.hasFocus() && !document.hidden; lastActivity = performance.now(); };
    const events = ["pointerdown", "keydown", "input", "scroll"];
    events.forEach((e) => window.addEventListener(e, activity, true));
    window.addEventListener("focus", visibility); window.addEventListener("blur", visibility);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("submit", tick, true);
    const timer = setInterval(tick, 250);
    return () => {
      clearInterval(timer); events.forEach((e) => window.removeEventListener(e, activity, true));
      window.removeEventListener("focus", visibility); window.removeEventListener("blur", visibility);
      document.removeEventListener("visibilitychange", visibility); document.removeEventListener("submit", tick, true);
    };
  }, []);
  return input;
}

export function Timing({ requestId }: { requestId: string }) {
  const ref = useActiveTime();
  return <><input type="hidden" name="requestId" value={requestId} /><input ref={ref} type="hidden" name="activeMs" defaultValue="" /></>;
}

export function UploadRunForm({ action: serverAction, requestId, maxFileMb }: { action: Action; requestId: string; maxFileMb: number }) {
  const [state, action, pending] = useActionState(serverAction, INITIAL_ACTION_STATE);
  const field = (name: string, label: string, type = "text", required = true, hint?: string) => <Field key={name} name={name} label={label} error={state.fieldErrors?.[name]} hint={hint}>
    <input id={name} name={name} type={type} required={required} className="input" defaultValue={state.values?.[name]} aria-invalid={!!state.fieldErrors?.[name]} />
  </Field>;
  return <form action={action} className="space-y-4 px-5 py-4" noValidate>
    <Timing requestId={requestId} /><FormMessage state={state} />
    {field("jobReference", "Job reference")}
    <div className="grid gap-4 sm:grid-cols-2">{field("needBy", "Need-by date", "date")}{field("responseDue", "Quotes due", "date")}</div>
    <Field name="currency" label="Currency" error={state.fieldErrors?.currency}><select id="currency" name="currency" className="input" defaultValue={state.values?.currency ?? "USD"}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
    <Field name="deliveryBasis" label="Delivery basis" error={state.fieldErrors?.deliveryBasis}><select id="deliveryBasis" name="deliveryBasis" className="input" defaultValue={state.values?.deliveryBasis ?? "delivered_to_site"}>{Object.entries(DELIVERY_BASES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
    {field("deliveryLocation", "Delivery location", "text", false, "Required unless the delivery basis is pickup from supplier.")}{field("deliveryPostalCode", "Delivery postal code", "text", false, "Required unless the delivery basis is pickup from supplier; used to match suppliers who serve the area.")}{field("deliveryNotes", "Delivery notes", "text", false)}
    <Field name="file" label="Takeoff file" error={state.fieldErrors?.file} hint={`UTF-8 CSV, up to ${maxFileMb} MB. Columns: Item, Description, Spec, Qty, UOM, Notes.`}><input id="file" name="file" type="file" accept=".csv,text/csv" className="input" required /></Field>
    <p className="text-sm text-muted">Pier creates the job, groups the scope and prepares requests. Nothing goes to suppliers before your one batch approval.</p>
    <button className="btn btn-primary" disabled={pending}>{pending ? "Uploading…" : "Start sourcing"}</button>
  </form>;
}

export function RunBoundaryForm({ action: serverAction, requestId, batch, recommendationId, warnings = [] }: { action: Action; requestId: string; batch?: { id: string; hash: string }; recommendationId?: string; warnings?: { id: string; label: string }[] }) {
  const [state, action, pending] = useActionState(serverAction, INITIAL_ACTION_STATE);
  return <form action={action} className="space-y-4 px-5 py-4">
    <Timing requestId={requestId} /><FormMessage state={state} />
    {recommendationId && <input type="hidden" name="recommendationId" value={recommendationId} />}
    {batch && warnings.map((w) => <label key={w.id} className="flex gap-2 text-sm"><input type="checkbox" name="acknowledgedWarningId" value={w.id} required />{w.label}</label>)}
    {batch && <><input type="hidden" name="approvalId" value={batch.id} /><input type="hidden" name="batchSha256" value={batch.hash} /><label className="flex gap-2 text-sm"><input type="checkbox" name="confirmed" required />I reviewed every recipient, scope and exact message in this synthetic batch.</label></>}
    <button className="btn btn-primary" disabled={pending || state.ok}>{batch ? "Approve synthetic RFQ batch" : "Finish review"}</button>
  </form>;
}

export function RunRefresh() {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => { if (!document.hidden) router.refresh(); };
    const timer = setInterval(refresh, 3000);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [router]);
  return <p className="text-xs text-muted">Progress updates automatically with JavaScript. Without it, reload to see background work.</p>;
}

export function RunChangeForm({ action: serverAction, requestId: initialRequestId, recommendationId, expectedOverrideVersion, offers, permalink, enabled = true }: {
  action: Action; requestId: string; recommendationId: string; expectedOverrideVersion: number;
  offers?: { id: string; label: string; checked: boolean }[]; permalink: string; enabled?: boolean;
}) {
  const [state, action, pending] = useActionState(serverAction, INITIAL_ACTION_STATE, permalink);
  // A refresh may show newer evidence beside an in-progress draft. It must not
  // silently authorize that draft against a version the buyer has not reviewed.
  const [draft] = useState({ requestId: initialRequestId, recommendationId, expectedOverrideVersion });
  const [initialSelection] = useState(() => new Set(offers?.filter((o) => o.checked).map((o) => o.id)));
  const selected = state.values?.rfqIds ? new Set<string>(JSON.parse(state.values.rfqIds)) : null;
  const override = offers !== undefined;
  return <form action={action} className="space-y-4 px-5 py-4" noValidate>
    <Timing requestId={state.values?.requestId ?? draft.requestId} /><FormMessage state={state} />
    <input type="hidden" name="recommendationId" value={state.values?.recommendationId ?? draft.recommendationId} />
    <input type="hidden" name="expectedOverrideVersion" value={state.values?.expectedOverrideVersion ?? draft.expectedOverrideVersion} />
    {offers && <fieldset className="space-y-2"><legend className="mb-2 font-medium">Complete supplier offers</legend>
      <p className="text-sm text-muted">Choose offers covering the whole package. Each offer keeps its quoted scope together; eligibility, costs and need-by constraints are checked again.</p>
      {offers.map((o) => <label key={o.id} className="flex gap-2 text-sm"><input type="checkbox" name="rfqIds" value={o.id} defaultChecked={selected ? selected.has(o.id) : initialSelection.has(o.id)} />{o.label}</label>)}
      {state.fieldErrors?.rfqIds && <p className="text-sm text-red-700">{state.fieldErrors.rfqIds}</p>}
    </fieldset>}
    <Field name={override ? "overrideReason" : "revisionReason"} label={override ? "Override reason" : "Reason for revised run"} error={state.fieldErrors?.reason}>
      <textarea id={override ? "overrideReason" : "revisionReason"} name="reason" className="input" required maxLength={2000} defaultValue={state.values?.reason} />
    </Field>
    <p className="text-sm text-muted">{override ? "This saves an internal package choice, not a new lowest-cost recommendation. Nothing is sent or committed." : "This records your request only. It does not start re-planning or send messages. Any new outbound batch requires fresh approval."}</p>
    <button className="btn btn-primary" disabled={pending || !enabled}>{pending ? "Saving…" : override ? "Save package override" : "Request revised run"}</button>
  </form>;
}
