import Link from "next/link";
import { notFound } from "next/navigation";
import { MappingForm } from "@/components/package/mapping-form";
import { Badge, Card, CardHeader, Callout, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getImport, previewMapping } from "@/server/packages/service";
import { applyMappingAction } from "../../../actions";
import {
  FIELD_LABELS,
  TAKEOFF_FIELDS,
  emptyMapping,
  suggestMapping,
  validateMapping,
  type ColumnMapping,
  type TakeoffField,
} from "@/server/takeoff/lines";

const PREVIEW_ROWS = 200;
type Search = Record<string, string | string[] | undefined>;

function mappingFromSearch(search: Search, header: string[]): ColumnMapping {
  if (!TAKEOFF_FIELDS.some((f) => typeof search[f] === "string")) return suggestMapping(header);
  const mapping = emptyMapping();
  for (const field of TAKEOFF_FIELDS) {
    const raw = search[field];
    const index = typeof raw === "string" && /^\d{1,3}$/.test(raw) ? Number(raw) : null;
    mapping[field] = index !== null && index < header.length ? index : null;
  }
  return mapping;
}

export default async function ImportPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; packageId: string; importId: string }>;
  searchParams: Promise<Search>;
}) {
  const { projectId, packageId, importId } = await params;
  const search = await searchParams;
  const actor = await requireActor();
  const imp = await getImport(actor, importId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  if (imp.pkg.id !== packageId || imp.pkg.project.id !== projectId) notFound();

  const base = `/projects/${projectId}/packages/${packageId}`;
  const applied = imp.appliedMapping;
  const mapping = applied ?? mappingFromSearch(search, imp.header);
  const mappingErrors = validateMapping(mapping, imp.header.length) ?? {};
  const preview = await previewMapping(actor, imp.id, mapping);
  const fieldByColumn = new Map<number, TakeoffField>();
  for (const field of TAKEOFF_FIELDS) {
    const index = mapping[field];
    if (index !== null && !fieldByColumn.has(index)) fieldByColumn.set(index, field);
  }
  const usable = Object.keys(mappingErrors).length === 0;
  const lineCount = preview.totals.rows - preview.totals.blank;
  const replay = search.replay === "1";

  return (
    <>
      <PageHeader
        eyebrow={
          <>
            <Link href={`/projects/${projectId}`} className="hover:underline">
              {imp.pkg.project.name}
            </Link>{" "}
            /{" "}
            <Link href={base} className="hover:underline">
              {imp.pkg.name}
            </Link>
          </>
        }
        title={applied ? "Takeoff already imported" : "Choose takeoff columns"}
        description={`${imp.filename} · ${imp.rowCount} rows · uploaded by ${imp.createdByName} on ${formatDateTime(imp.createdAt)}`}
        actions={
          <a href={`/artifacts/${imp.artifactId}`} className="btn btn-secondary">
            Download original
          </a>
        }
      />
      <div className="space-y-6">
        {applied ? (
          <Callout tone="warning" role="status" title={replay ? "You already imported this exact file" : "This file is already in the package"}>
            Its rows were added to the package when it was first imported, so nothing was added again.{" "}
            <Link href={base} className="font-medium underline">
              Back to the package
            </Link>
          </Callout>
        ) : replay ? (
          <Callout tone="info" role="status" title="You uploaded this exact file before">
            It was not stored twice. Its columns were never chosen, so you can finish importing it here.
          </Callout>
        ) : null}
        {!applied && imp.draftLockVersion === null ? (
          <Callout tone="warning" title="The package scope is reviewed and locked">
            Start a new revision on the package before importing this file.
          </Callout>
        ) : null}

        {!applied && imp.draftLockVersion !== null ? (
          <Card>
            <CardHeader
              title="Which column is which?"
              description="We suggested a match from the headings. Check each one; nothing is imported until you confirm."
            />
            <MappingForm
              submitAction={applyMappingAction.bind(null, projectId, packageId, imp.id)}
              expectedVersion={imp.draftLockVersion}
              header={imp.header}
              mapping={mapping}
              mappingErrors={mappingErrors}
              lineCount={lineCount}
            />
          </Card>
        ) : null}

        <Card>
          <CardHeader
            title="Preview"
            description={
              usable
                ? `${preview.totals.ready} ready for scope · ${preview.totals.needsAttention} need attention (imported, left out of scope until fixed) · ${preview.totals.blank} blank (skipped)`
                : "Choose the description, quantity and unit columns to see how each row will import."
            }
          />
          <div className="overflow-x-auto">
            <table className="table-base">
              <thead>
                <tr>
                  <th scope="col">Row</th>
                  <th scope="col">Result</th>
                  {imp.header.map((name, index) => (
                    <th key={index} scope="col" className="normal-case">
                      {name || `Column ${index + 1}`}
                      <span className="block font-normal text-pier-700">
                        {fieldByColumn.has(index) ? `→ ${FIELD_LABELS[fieldByColumn.get(index)!]}` : "not used"}
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.rows.slice(0, PREVIEW_ROWS).map((row) => (
                  <tr key={row.rowNumber} className={row.blank ? "text-slate-400" : ""}>
                    <td className="tabular-nums">{row.rowNumber}</td>
                    <td className="min-w-40">
                      {row.blank ? (
                        <Badge>Blank, skipped</Badge>
                      ) : !usable ? null : row.issues.length === 0 ? (
                        <Badge tone="success">Ready</Badge>
                      ) : (
                        <span className="flex flex-col items-start gap-1">
                          {row.issues.map((issue) => (
                            <Badge key={issue} tone="danger">
                              {issue}
                            </Badge>
                          ))}
                        </span>
                      )}
                    </td>
                    {imp.header.map((_, index) => (
                      <td key={index} className={fieldByColumn.has(index) ? "" : "text-slate-400"}>
                        {row.cells[index] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.rows.length > PREVIEW_ROWS ? (
            <p className="px-5 py-3 text-sm text-slate-600">
              Showing the first {PREVIEW_ROWS} of {preview.rows.length} rows. The counts above cover every row.
            </p>
          ) : null}
        </Card>
      </div>
    </>
  );
}
