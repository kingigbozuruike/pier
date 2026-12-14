"use client";

import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useActionState, useTransition } from "react";
import { applyMappingAction } from "@/app/projects/[projectId]/packages/actions";
import { FormMessage } from "@/components/package/forms";
import { Badge, Card, CardHeader } from "@/components/ui";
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
  totals,
  lookAlikeCount,
  children,
}: {
  projectId: string;
  packageId: string;
  importId: string;
  expectedVersion: number;
  header: string[];
  mapping: ColumnMapping;
  mappingErrors: Record<string, string>;
  lineCount: number;
  totals: { ready: number; needsAttention: number; blank: number };
  lookAlikeCount: number;
  children: ReactNode;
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

  const columnFields = (required: boolean) => (
    <fieldset className="min-w-0">
      <legend className="mb-3 text-sm font-semibold">{required ? "Required fields" : "Optional fields"}</legend>
      <div className="grid gap-4 sm:grid-cols-3">
        {TAKEOFF_FIELDS.filter((field) => REQUIRED_FIELDS.includes(field) === required).map((field) => {
          return (
            <div key={field} className="min-w-0">
              <label htmlFor={`map-${field}`} className="label">
                {FIELD_LABELS[field]}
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
                <p id={`map-${field}-error`} className="mt-1 text-xs font-medium text-danger">
                  {errors[field]}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </fieldset>
  );

  return (
    <form action={action} className="space-y-6" noValidate>
      <input type="hidden" name="expectedVersion" value={expectedVersion} />
      <Card>
        <CardHeader
          title="1. Map columns"
          description="Pier suggests matches from the CSV headings. Check them before adding any lines."
        />
        <div className="space-y-5 px-4 py-4">
          {columnFields(true)}
          <div className="border-t border-divider pt-4">{columnFields(false)}</div>
        </div>
      </Card>

      <div aria-busy={refreshing}>{children}</div>

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4 p-4">
          <div className="min-w-0 space-y-2">
            <h2 className="text-base font-semibold">3. Add lines to the package</h2>
            <div role="status" className="flex flex-wrap gap-2">
              {refreshing ? <span className="text-sm text-muted">Updating preview…</span> : blocked ? (
                <span className="text-sm text-muted">Resolve the column mapping to see how rows will import.</span>
              ) : (
                <>
                  <Badge tone="success">{totals.ready} ready for scope</Badge>
                  <Badge tone="warning">{totals.needsAttention} left out of scope</Badge>
                  <Badge>{totals.blank} blank {totals.blank === 1 ? "row" : "rows"} skipped</Badge>
                  <Badge tone={lookAlikeCount > 0 ? "warning" : "neutral"}>{lookAlikeCount} look-alike {lookAlikeCount === 1 ? "row" : "rows"}</Badge>
                </>
              )}
            </div>
            {!refreshing && !blocked ? (
              <p className="text-sm text-muted">Rows that need attention are kept out of scope. Look-alikes are not merged.</p>
            ) : null}
          </div>
          <button type="submit" className="btn btn-primary" disabled={pending || refreshing || blocked}>
            {pending ? "Adding…" : `Add ${lineCount} ${lineCount === 1 ? "line" : "lines"} to the package`}
          </button>
        </div>
        {state.conflict || (state.message && Object.keys(state.fieldErrors ?? {}).length === 0) ? (
          <div className="px-4 pb-4"><FormMessage state={state} /></div>
        ) : null}
      </Card>
    </form>
  );
}
