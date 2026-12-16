"use client";

import { ListPlus, Plus } from "lucide-react";
import { useActionState, useRef, useState } from "react";
import { saveQuoteAction, type QuoteRoute } from "@/app/projects/[projectId]/packages/[packageId]/rfqs/[rfqId]/quotes/actions";
import { FormMessage } from "@/components/package/forms";
import { keepInputs } from "@/components/quote/forms";
import { Badge, Field } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import { CURRENCIES } from "@/server/packages/options";
import { ADJUSTMENTS, ADJUSTMENT_STATUSES, LEAD_TIME_TRIGGERS, MAX_EXTRA_QUOTE_LINES, TAX_BASES } from "@/server/quotes/options";
import type { QuoteView } from "@/server/quotes/service";

interface LineState {
  key: number;
  supplierItemRef: string;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  quotedLineTotal: string;
  isAlternate: boolean;
  alternateNote: string;
  sourceRef: string;
  matchStatus: string;
  rfqLineId: string;
  conversionFactor: string;
  conversionEvidence: string;
  substitution: string;
  substitutionDecidedBy: string;
  substitutionNote: string;
}

const BLANK_LINE: Omit<LineState, "key"> = {
  supplierItemRef: "",
  description: "",
  quantity: "",
  unit: "",
  unitPrice: "",
  quotedLineTotal: "",
  isAlternate: false,
  alternateNote: "",
  sourceRef: "",
  matchStatus: "",
  rfqLineId: "",
  conversionFactor: "",
  conversionEvidence: "",
  substitution: "none",
  substitutionDecidedBy: "",
  substitutionNote: "",
};

const ADJUSTMENT_LABELS = { freight: "Freight", tax: "Tax", fees: "Other fees", discount: "Discount" } as const;

function initialHeader(view: QuoteView): Record<string, string> {
  const h = view.header;
  const out: Record<string, string> = {
    supplierQuoteRef: h.supplierQuoteRef ?? "",
    quoteDate: h.quoteDate ?? "",
    validUntil: h.validUntil ?? "",
    currency: h.currency ?? view.packageCurrency ?? "",
    taxBasis: h.taxBasis,
    paymentTerms: h.paymentTerms ?? "",
    deliveryTerms: h.deliveryTerms ?? "",
    quotedTotal: h.quotedTotal ?? "",
    leadTimeDays: h.leadTimeDays === null ? "" : String(h.leadTimeDays),
    leadTimeTrigger: h.leadTimeTrigger,
    leadTimeSource: h.leadTimeSource ?? "",
    deliveryLatestDate: h.deliveryLatestDate ?? "",
    deliveryCommitmentSource: h.deliveryCommitmentSource ?? "",
    remarks: h.remarks ?? "",
  };
  for (const key of ADJUSTMENTS) {
    out[`${key}Status`] = h.adjustments[key].status;
    out[`${key}Amount`] = h.adjustments[key].amount ?? "";
  }
  return out;
}

export function QuoteEditor({ route, view }: { route: QuoteRoute; view: QuoteView }) {
  const [state, action, pending] = useActionState(saveQuoteAction.bind(null, route, view.id), INITIAL_ACTION_STATE);
  const nextKey = useRef(view.lines.length);
  const [header, setHeader] = useState(() => initialHeader(view));
  const [lines, setLines] = useState<LineState[]>(() =>
    view.lines.map((l, i) => ({
      key: i,
      supplierItemRef: l.supplierItemRef ?? "",
      description: l.description,
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      quotedLineTotal: l.quotedLineTotal ?? "",
      isAlternate: l.isAlternate,
      alternateNote: l.alternateNote ?? "",
      sourceRef: l.sourceRef ?? "",
      matchStatus: l.match?.status ?? "",
      rfqLineId: l.match?.rfqLineId ?? "",
      conversionFactor: l.match?.conversionFactor ?? "",
      conversionEvidence: l.match?.conversionEvidence ?? "",
      substitution: l.match?.substitution ?? "none",
      substitutionDecidedBy: l.match?.substitutionDecidedBy ?? "",
      substitutionNote: l.match?.substitutionNote ?? "",
    })),
  );
  const errors = state.ok ? {} : (state.fieldErrors ?? {});
  const hasErrors = Object.keys(errors).length > 0;

  const set = (key: string, value: string) => setHeader((h) => ({ ...h, [key]: value }));
  const setLine = (key: number, patch: Partial<LineState>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  /**
   * A conversion or substitution decision belongs to one requested line. Pointing the quote line elsewhere
   * clears the conversion and puts a substitute back to "not decided", so the decision is made again.
   */
  const rematch = (key: number, patch: Partial<LineState>) =>
    setLines((ls) =>
      ls.map((l) =>
        l.key === key
          ? {
              ...l,
              ...patch,
              conversionFactor: "",
              conversionEvidence: "",
              substitution: l.substitution === "none" ? "none" : "pending",
              substitutionDecidedBy: "",
              substitutionNote: "",
            }
          : l,
      ),
    );
  const addLine = (patch: Partial<LineState> = {}) => setLines((ls) => [...ls, { ...BLANK_LINE, ...patch, key: nextKey.current++ }]);
  const addRequested = () =>
    setLines((ls) => [
      ...ls,
      ...view.requested.map((r) => ({
        ...BLANK_LINE,
        key: nextKey.current++,
        description: r.description,
        quantity: r.quantity,
        unit: r.unit,
        matchStatus: "matched",
        rfqLineId: r.id,
      })),
    ]);

  const payload = JSON.stringify({ ...header, lines: lines.map((l) => ({ ...l, key: undefined })) });

  const input = (key: string, label: string, opts: { type?: string; placeholder?: string; hint?: string; className?: string } = {}) => (
    <div className={opts.className}>
      <Field name={`q-${key}`} label={label} error={errors[key]} hint={opts.hint}>
        <input
          id={`q-${key}`}
          type={opts.type ?? "text"}
          value={header[key]}
          placeholder={opts.placeholder}
          onChange={(e) => set(key, e.target.value)}
          aria-invalid={errors[key] ? true : undefined}
          aria-describedby={errors[key] ? `q-${key}-error` : opts.hint ? `q-${key}-hint` : undefined}
          className={`input ${errors[key] ? "input-invalid" : ""}`}
        />
      </Field>
    </div>
  );
  const select = (key: string, label: string, options: Record<string, string> | readonly string[], blank?: string) => (
    <Field name={`q-${key}`} label={label} error={errors[key]}>
      <select
        id={`q-${key}`}
        value={header[key]}
        onChange={(e) => set(key, e.target.value)}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={errors[key] ? `q-${key}-error` : undefined}
        className={`input ${errors[key] ? "input-invalid" : ""}`}
      >
        {blank ? <option value="">{blank}</option> : null}
        {(Array.isArray(options) ? options.map((o) => [o, o]) : Object.entries(options)).map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <form onSubmit={keepInputs(action)} className="divide-y divide-divider" noValidate>
      <input type="hidden" name="expectedVersion" value={view.lockVersion} />
      <input type="hidden" name="payload" value={payload} />

      <section className="space-y-4 p-4 sm:p-5" aria-labelledby="q-terms">
        <h3 id="q-terms" className="text-base font-semibold text-fg">
          Quote details and terms
        </h3>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {input("supplierQuoteRef", "Supplier's quote number")}
          {input("quoteDate", "Quote date", { type: "date" })}
          {input("validUntil", "Valid until", { type: "date" })}
          {select("currency", "Currency", CURRENCIES, "Not set")}
          {select("taxBasis", "Tax basis", TAX_BASES)}
          {input("paymentTerms", "Payment terms", { placeholder: "Net 30" })}
          {input("deliveryTerms", "Delivery terms", { className: "sm:col-span-2" })}
          {input("leadTimeDays", "Lead time (days)")}
          {select("leadTimeTrigger", "Lead time starts", LEAD_TIME_TRIGGERS)}
          {input("leadTimeSource", "Where the lead time is stated", { placeholder: "Page 1, terms", className: "sm:col-span-2" })}
        </div>
      </section>

      <section id="quote-lines" className="scroll-mt-16 space-y-4 p-4 sm:p-5" aria-labelledby="q-lines">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h3 id="q-lines" className="text-base font-semibold text-fg">
              Quoted lines
            </h3>
            <p className="mt-1 max-w-prose text-sm text-muted">
              Enter each line as the supplier wrote it, then say which requested line it answers. Use plain numbers, such as 1250 or 12.5.
            </p>
          </div>
          {lines.length === 0 && view.requested.length > 0 ? (
            <button type="button" className="btn btn-secondary btn-sm" onClick={addRequested}>
              <ListPlus aria-hidden="true" size={16} />
              Start with one row per requested line
            </button>
          ) : null}
        </div>
        {errors.lines ? <p className="text-xs font-medium text-danger">{errors.lines}</p> : null}
        {lines.map((line, i) => {
          const at = (field: string) => errors[`lines.${i}.${field}`];
          const cell = (field: keyof LineState, label: string, opts: { className?: string; numeric?: boolean; placeholder?: string } = {}) => (
            <div className={opts.className}>
              <label htmlFor={`l-${line.key}-${field}`} className="label">
                {label}
              </label>
              <input
                id={`l-${line.key}-${field}`}
                value={line[field] as string}
                inputMode={opts.numeric ? "decimal" : undefined}
                placeholder={opts.placeholder}
                onChange={(e) => setLine(line.key, { [field]: e.target.value })}
                aria-invalid={at(field) ? true : undefined}
                aria-describedby={at(field) ? `l-${line.key}-${field}-error` : undefined}
                className={`input ${opts.numeric ? "text-right tabular-nums" : ""} ${at(field) ? "input-invalid" : ""}`}
              />
              {at(field) ? (
                <p id={`l-${line.key}-${field}-error`} className="mt-1 text-xs font-medium text-danger">
                  {at(field)}
                </p>
              ) : null}
            </div>
          );
          const want = view.requested.find((r) => r.id === line.rfqLineId);
          return (
            <fieldset key={line.key} className="min-w-0 space-y-4 rounded-lg border border-divider bg-canvas p-3 sm:p-4">
              <legend className="px-1 text-sm font-semibold text-fg">Line {i + 1}</legend>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
                {cell("description", "Description as quoted", { className: "col-span-2 sm:col-span-4" })}
                {cell("supplierItemRef", "Supplier item no.", { className: "sm:col-span-2" })}
                {cell("quantity", "Qty", { className: "sm:col-span-1", numeric: true })}
                {cell("unit", "Unit", { className: "sm:col-span-1" })}
                {cell("unitPrice", "Unit price", { className: "sm:col-span-2", numeric: true })}
                {cell("quotedLineTotal", "Line total stated", { className: "sm:col-span-2", numeric: true, placeholder: "If shown" })}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-divider pt-3">
                <p className="text-sm font-semibold text-fg">Scope matching</p>
                {line.matchStatus === "unmatched" ? <Badge tone="warning">Not requested</Badge> : null}
                {line.matchStatus === "ambiguous" ? <Badge tone="warning">Unclear</Badge> : null}
                {!line.matchStatus ? <Badge>Not decided</Badge> : null}
              </div>
              <div className="grid gap-3 sm:grid-cols-6">
                <div className="sm:col-span-3">
                  <Field name={`l-${line.key}-match`} label="This line" error={at("matchStatus")}>
                    <select
                      id={`l-${line.key}-match`}
                      value={line.matchStatus}
                      onChange={(e) => rematch(line.key, { matchStatus: e.target.value })}
                      aria-invalid={at("matchStatus") ? true : undefined}
                      aria-describedby={at("matchStatus") ? `l-${line.key}-match-error` : undefined}
                      className={`input ${at("matchStatus") ? "input-invalid" : ""}`}
                    >
                      <option value="">Not decided yet</option>
                      <option value="matched">Answers a requested line</option>
                      <option value="unmatched">Was not requested</option>
                      <option value="ambiguous">Is unclear</option>
                    </select>
                  </Field>
                </div>
                {line.matchStatus === "matched" || line.matchStatus === "ambiguous" ? (
                  <div className="min-w-0 sm:col-span-3">
                    <Field name={`l-${line.key}-rfq`} label={line.matchStatus === "ambiguous" ? "Requested line it might answer" : "Requested line"} error={at("rfqLineId")}>
                      <select
                        id={`l-${line.key}-rfq`}
                        value={line.rfqLineId}
                        onChange={(e) => rematch(line.key, { rfqLineId: e.target.value })}
                        aria-invalid={at("rfqLineId") ? true : undefined}
                        aria-describedby={at("rfqLineId") ? `l-${line.key}-rfq-error` : undefined}
                        className={`input ${at("rfqLineId") ? "input-invalid" : ""}`}
                      >
                        <option value="">{line.matchStatus === "ambiguous" ? "None in particular" : "Choose a line"}</option>
                        {view.requested.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.position}. {r.description} · {r.quantity} {r.unit}
                          </option>
                        ))}
                      </select>
                    </Field>
                  </div>
                ) : null}
                {cell("sourceRef", "Where in the quote", { className: "sm:col-span-3", placeholder: "Page 1, row 3" })}
                <label className="flex min-h-11 items-center gap-2 self-end text-sm text-fg sm:col-span-3">
                  <input
                    type="checkbox"
                    checked={line.isAlternate}
                    onChange={(e) => setLine(line.key, { isAlternate: e.target.checked })}
                    className="size-4 accent-primary"
                  />
                  Offered as an alternate
                </label>
              </div>
              {line.matchStatus === "matched" ? (
                <div className="grid gap-3 sm:grid-cols-6">
                  {cell("conversionFactor", want ? `${want.unit} per ${line.unit || "quoted unit"}` : "Unit conversion", {
                    className: "sm:col-span-2",
                    numeric: true,
                    placeholder: "Same unit",
                  })}
                  {cell("conversionEvidence", "Where the conversion comes from", { className: "sm:col-span-4", placeholder: "Quote page 1: box of 10" })}
                  <div className="sm:col-span-3">
                    <Field name={`l-${line.key}-sub`} label="Substitution" error={at("substitution")}>
                      <select
                        id={`l-${line.key}-sub`}
                        value={line.substitution}
                        onChange={(e) => setLine(line.key, { substitution: e.target.value })}
                        aria-invalid={at("substitution") ? true : undefined}
                        aria-describedby={at("substitution") ? `l-${line.key}-sub-error` : undefined}
                        className={`input ${at("substitution") ? "input-invalid" : ""}`}
                      >
                        <option value="none">As specified</option>
                        <option value="pending">Substitute, not decided</option>
                        <option value="approved">Substitute, approved</option>
                        <option value="rejected">Substitute, rejected</option>
                      </select>
                    </Field>
                  </div>
                  {line.substitution !== "none" ? (
                    <>
                      {cell("substitutionDecidedBy", "Decided by", { className: "sm:col-span-3", placeholder: "Name and role" })}
                      {cell("substitutionNote", "Substitution note", { className: "sm:col-span-6" })}
                    </>
                  ) : null}
                </div>
              ) : null}
              {line.isAlternate ? cell("alternateNote", "Alternate note") : null}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLines((ls) => ls.filter((l) => l.key !== line.key))}>
                Remove line {i + 1}
              </button>
            </fieldset>
          );
        })}
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => addLine()} disabled={lines.length >= Math.max(view.requested.length + MAX_EXTRA_QUOTE_LINES, view.lines.length)}>
          <Plus aria-hidden="true" size={16} />
          Add a line
        </button>
      </section>

      <section className="space-y-4 p-4 sm:p-5" aria-labelledby="q-adjust">
        <div>
          <h3 id="q-adjust" className="text-base font-semibold text-fg">
            Totals and adjustments
          </h3>
          <p className="mt-1 max-w-prose text-sm text-muted">
            Leave &quot;Not stated&quot; when the quote does not say. Pier never treats a missing amount as zero; enter 0 only if the quote says
            so.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {ADJUSTMENTS.map((key) => (
            <div key={key} className="space-y-2">
              {select(`${key}Status`, ADJUSTMENT_LABELS[key], ADJUSTMENT_STATUSES)}
              {header[`${key}Status`] === "known" || header[`${key}Amount`] !== "" ? (
                <div>
                  <label htmlFor={`q-${key}Amount`} className="sr-only">
                    {ADJUSTMENT_LABELS[key]} amount
                  </label>
                  <input
                    id={`q-${key}Amount`}
                    value={header[`${key}Amount`]}
                    inputMode="decimal"
                    placeholder="Amount"
                    onChange={(e) => set(`${key}Amount`, e.target.value)}
                    aria-invalid={errors[`${key}Amount`] ? true : undefined}
                    aria-describedby={errors[`${key}Amount`] ? `q-${key}Amount-error` : undefined}
                    className={`input text-right tabular-nums ${errors[`${key}Amount`] ? "input-invalid" : ""}`}
                  />
                  {errors[`${key}Amount`] ? (
                    <p id={`q-${key}Amount-error`} className="mt-1 text-xs font-medium text-danger">{errors[`${key}Amount`]}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {input("quotedTotal", "Total stated on the quote", { hint: "If shown. Kept alongside the computed total." })}
          {input("deliveryLatestDate", "Latest committed delivery date", { type: "date" })}
          {input("deliveryCommitmentSource", "Where the delivery date is stated", { placeholder: "Page 1, delivery commitment" })}
        </div>
        <div>
          <label htmlFor="q-remarks" className="label">
            Remarks
          </label>
          <textarea
            id="q-remarks"
            rows={2}
            maxLength={2000}
            value={header.remarks}
            onChange={(e) => set("remarks", e.target.value)}
            aria-invalid={errors.remarks ? true : undefined}
            className={`input ${errors.remarks ? "input-invalid" : ""}`}
          />
          {errors.remarks ? <p className="mt-1 text-xs font-medium text-danger">{errors.remarks}</p> : null}
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-3 bg-canvas p-4 sm:px-5">
        <button type="submit" className="btn btn-primary" disabled={pending}>
          {pending ? "Saving…" : "Save quote"}
        </button>
        {state.ok && state.message ? (
          <p role="status" className="text-sm font-medium text-success">{state.message}</p>
        ) : (
          <FormMessage state={hasErrors && !state.conflict ? { ok: false, message: "Nothing was saved. Check the highlighted fields." } : state} />
        )}
      </div>
    </form>
  );
}
