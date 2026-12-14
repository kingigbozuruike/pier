"use client";

import { useActionState, useEffect, useState } from "react";
import { setLineSelectedAction, updateLineAction } from "@/app/projects/[projectId]/packages/actions";
import { FormMessage } from "@/components/package/forms";
import { Badge } from "@/components/ui";
import { INITIAL_ACTION_STATE } from "@/server/action-state";
import type { LineView } from "@/server/packages/service";

interface Ctx {
  projectId: string;
  packageId: string;
  expectedVersion: number;
  editable: boolean;
}

export function TakeoffTable({ lines, ...ctx }: Ctx & { lines: LineView[] }) {
  const [editingId, setEditingId] = useState<string | null>(null);
  return (
    <div role="region" aria-label="Scope lines table" tabIndex={0} className="@container overflow-x-auto rounded-b-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
      <table className="table-base">
        <thead>
          <tr>
            <th scope="col" className="w-24">
              Scope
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
            <th scope="col">Notes</th>
            <th scope="col">Source</th>
            {ctx.editable ? <th scope="col" aria-label="Line actions" className="w-16" /> : null}
          </tr>
        </thead>
        <tbody>
          {lines.map((line) =>
            ctx.editable && editingId === line.id ? (
              <EditRow key={line.id} line={line} ctx={ctx} onDone={() => setEditingId(null)} />
            ) : (
              <LineRow key={line.id} line={line} ctx={ctx} onEdit={() => setEditingId(line.id)} />
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

function LineRow({ line, ctx, onEdit }: { line: LineView; ctx: Ctx; onEdit: () => void }) {
  const [state, action, pending] = useActionState(
    setLineSelectedAction.bind(null, ctx.projectId, ctx.packageId, line.id, !line.selected),
    INITIAL_ACTION_STATE,
  );
  const hasIssues = line.issues.length > 0;
  return (
    <>
      <tr className={line.selected ? "" : "bg-rail text-muted"}>
        <td>
          {ctx.editable ? (
            <form action={action}>
              <input type="hidden" name="expectedVersion" value={ctx.expectedVersion} />
              <button
                type="submit"
                role="switch"
                aria-checked={line.selected}
                aria-label={`Line ${line.position} in scope`}
                disabled={pending || (!line.selected && hasIssues)}
                title={!line.selected && hasIssues ? "Fix this line before adding it to scope" : undefined}
                className={`btn btn-secondary btn-sm w-24 ${line.selected ? "enabled:bg-[var(--pier-current)] enabled:text-link enabled:hover:bg-hover" : ""}`}
              >
                {pending ? "Saving…" : line.selected ? "In scope" : "Left out"}
              </button>
            </form>
          ) : (
            <Badge tone={line.selected ? "success" : "neutral"}>{line.selected ? "In scope" : "Left out"}</Badge>
          )}
        </td>
        <td className="tabular-nums">{line.position}</td>
        <td>{line.itemRef}</td>
        <td className="min-w-48 max-w-96 wrap-anywhere">
          {line.description ?? <span className="italic">None</span>}
          <div className="mt-1 flex flex-wrap gap-1 empty:hidden [&>span]:max-w-40 [&>span]:wrap-anywhere [&>span]:whitespace-normal sm:[&>span]:max-w-72">
            {line.issues.map((issue) => (
              <Badge key={issue} tone="danger">
                {issue}
              </Badge>
            ))}
            {line.lookAlikePositions.length > 0 ? (
              <Badge tone="warning">
                Looks the same as line {line.lookAlikePositions.join(", ")}
                {line.lookAlikeCount > line.lookAlikePositions.length
                  ? ` and ${line.lookAlikeCount - line.lookAlikePositions.length} more`
                  : ""}
                . All are kept.
              </Badge>
            ) : null}
            {line.edited ? <Badge tone="info">Edited</Badge> : null}
          </div>
        </td>
        <td>{line.spec}</td>
        <td className="num">{line.quantity}</td>
        <td>{line.unit}</td>
        <td className="max-w-56 wrap-anywhere">{line.notes}</td>
        <td className="min-w-24 max-w-44 wrap-anywhere text-xs text-muted">
          {line.sourceRowNumber ? (
            <>
              {line.sourceFilename}
              <br />
              row {line.sourceRowNumber}
            </>
          ) : (
            "Entered by hand"
          )}
        </td>
        {ctx.editable ? (
          <td>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onEdit} aria-label={`Edit line ${line.position}`}>
              Edit
            </button>
          </td>
        ) : null}
      </tr>
      {!state.ok && state.message ? (
        <tr>
          <td colSpan={10}>
            <FormMessage state={state} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function EditRow({ line, ctx, onDone }: { line: LineView; ctx: Ctx; onDone: () => void }) {
  const [state, action, pending] = useActionState(
    updateLineAction.bind(null, ctx.projectId, ctx.packageId, line.id),
    INITIAL_ACTION_STATE,
  );
  useEffect(() => {
    if (state.ok) onDone();
  }, [state, onDone]);
  const errors = state.fieldErrors ?? {};
  const value = (key: "itemRef" | "description" | "spec" | "quantity" | "unit" | "notes") =>
    state.values?.[key] ?? line[key] ?? "";
  const field = (key: Parameters<typeof value>[0], label: string, className: string, hint?: string) => (
    <div className={className}>
      <label htmlFor={`${key}-${line.id}`} className="label">
        {label}
      </label>
      <input
        id={`${key}-${line.id}`}
        name={key}
        defaultValue={value(key)}
        inputMode={key === "quantity" ? "decimal" : undefined}
        aria-invalid={errors[key] ? true : undefined}
        aria-describedby={errors[key] ? `${key}-${line.id}-error` : hint ? `${key}-${line.id}-hint` : undefined}
        className={`input ${errors[key] ? "input-invalid" : ""}`}
      />
      {errors[key] ? (
        <p id={`${key}-${line.id}-error`} className="mt-1 text-xs font-medium text-danger">
          {errors[key]}
        </p>
      ) : hint ? (
        <p id={`${key}-${line.id}-hint`} className="mt-1 text-xs text-muted">{hint}</p>
      ) : null}
    </div>
  );
  const rawHint =
    line.quantity === null && line.rawQuantity?.trim() ? `The file says "${line.rawQuantity.trim()}"` : undefined;
  return (
    <tr className="bg-rail">
      <td colSpan={10}>
        <form action={action} className="max-w-[calc(100cqw-1.5rem)] space-y-3 py-2" noValidate>
          <input type="hidden" name="expectedVersion" value={ctx.expectedVersion} />
          <p className="text-sm font-medium text-fg">
            Editing line {line.position}
            {line.sourceRowNumber ? (
              <span className="font-normal text-muted">
                {" "}
                · from {line.sourceFilename} row {line.sourceRowNumber}. The original values from the file are kept.
              </span>
            ) : null}
          </p>
          <div className="grid gap-3 @2xl:grid-cols-12">
            {field("itemRef", "Item", "@2xl:col-span-2")}
            {field("description", "Description", "@2xl:col-span-5")}
            {field("spec", "Spec", "@2xl:col-span-5")}
            {field("quantity", "Quantity", "@2xl:col-span-2", rawHint)}
            {field("unit", "Unit", "@2xl:col-span-2")}
            {field("notes", "Notes", "@2xl:col-span-8")}
          </div>
          <div className="flex items-center gap-2">
            <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
              {pending ? "Saving…" : "Save line"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDone}>
              Cancel
            </button>
            {Object.keys(errors).length === 0 || state.conflict ? <FormMessage state={state} /> : null}
          </div>
        </form>
      </td>
    </tr>
  );
}
