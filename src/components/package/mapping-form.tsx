"use client";

import { usePathname, useRouter } from "next/navigation";
import { useActionState, useTransition } from "react";
import { applyMappingAction } from "@/app/projects/[projectId]/packages/actions";
import { FormMessage } from "@/components/package/forms";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import { FIELD_LABELS, REQUIRED_FIELDS, TAKEOFF_FIELDS, type ColumnMapping, type TakeoffField } from "@/server/takeoff/lines";

export function MappingForm({
  projectId,
  packageId,
  importId,
  expectedVersion,
  header,
  mapping,
  mappingErrors,
  lineCount,
}: {
  projectId: string;
  packageId: string;
  importId: string;
  expectedVersion: number;
  header: string[];
  mapping: ColumnMapping;
  mappingErrors: Record<string, string>;
  lineCount: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [refreshing, startTransition] = useTransition();
  const [state, action, pending] = useActionState(
    applyMappingAction.bind(null, projectId, packageId, importId),
    INITIAL_ACTION_STATE,
  );
  const errors = { ...mappingErrors, ...(state.fieldErrors ?? {}) };
  const blocked = Object.keys(mappingErrors).length > 0;

  // Changing a column re-renders the preview on the server; nothing is saved until the buyer confirms.
  const change = (field: TakeoffField, value: string) => {
    const params = new URLSearchParams();
    for (const f of TAKEOFF_FIELDS) {
      const index = f === field ? value : mapping[f] === null ? "" : String(mapping[f]);
      params.set(f, index === "" ? "none" : index);
    }
    startTransition(() => router.replace(`${pathname}?${params.toString()}`, { scroll: false }));
  };

  return (
    <form action={action} className="space-y-4 px-5 py-4" noValidate>
      <input type="hidden" name="expectedVersion" value={expectedVersion} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {TAKEOFF_FIELDS.map((field) => {
          const required = REQUIRED_FIELDS.includes(field);
          return (
            <div key={field}>
              <label htmlFor={`map-${field}`} className="label">
                {FIELD_LABELS[field]} {required ? null : <span className="font-normal text-slate-500">(optional)</span>}
              </label>
              <select
                id={`map-${field}`}
                name={field}
                value={mapping[field] === null ? "" : String(mapping[field])}
                onChange={(e) => change(field, e.target.value)}
                aria-invalid={errors[field] ? true : undefined}
                aria-describedby={errors[field] ? `map-${field}-error` : undefined}
                className={`input ${errors[field] ? "input-invalid" : ""}`}
              >
                <option value="">{required ? "Choose a column" : "Not in this file"}</option>
                {header.map((name, index) => (
                  <option key={index} value={index}>
                    {name || `Column ${index + 1} (no heading)`}
                  </option>
                ))}
              </select>
              {errors[field] ? (
                <p id={`map-${field}-error`} className="mt-1 text-xs font-medium text-red-700">
                  {errors[field]}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className="btn btn-primary" disabled={pending || refreshing || blocked}>
          {pending ? "Adding…" : `Add ${lineCount} ${lineCount === 1 ? "line" : "lines"} to the package`}
        </button>
        {refreshing ? <span className="text-sm text-slate-500">Updating preview…</span> : null}
        {state.conflict || Object.keys(state.fieldErrors ?? {}).length === 0 ? <FormMessage state={state} /> : null}
      </div>
    </form>
  );
}
