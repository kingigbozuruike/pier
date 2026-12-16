import Link from "next/link";
import { notFound } from "next/navigation";
import { MappingForm } from "@/components/package/mapping-form";
import { Badge, Card, CardHeader, Callout, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getImport, previewMapping } from "@/server/packages/service";
import {
  FIELD_LABELS,
  TAKEOFF_FIELDS,
  emptyMapping,
  findLookAlikes,
  normalizeRow,
  rowShapeOf,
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
  const draftLockVersion = applied ? null : imp.draftLockVersion;
  const shape = rowShapeOf(imp.header, preview.rows);
  const lookAlikes = findLookAlikes(usable ? preview.rows.filter((row) => !row.blank).map((row) => ({
    ...normalizeRow(row.cells, mapping, shape),
    id: String(row.rowNumber),
    position: row.rowNumber,
  })) : []);

  const previewTable = (
    <Card>
      <CardHeader
        title={draftLockVersion !== null ? "2. Preview rows" : "Source rows"}
        description={
          usable
            ? draftLockVersion === null
              ? `${preview.totals.ready} ready for scope · ${preview.totals.needsAttention} ${preview.totals.needsAttention === 1 ? "needs" : "need"} attention · ${preview.totals.blank} blank ${preview.totals.blank === 1 ? "row" : "rows"} skipped`
              : "Check the mapped headings and how each source row will import."
            : "Choose the description, quantity and unit columns to see how each row will import."
        }
      />
      <div role="region" aria-label="Source row preview table" tabIndex={0} className="max-h-80 overflow-auto rounded-b-xl focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus">
        <table className="table-base">
          <thead className="sticky top-0">
            <tr>
              <th scope="col">Row</th>
              <th scope="col">Result</th>
              {imp.header.map((name, index) => (
                <th key={index} scope="col" className="normal-case">
                  {name || `Column ${index + 1}`}
                  <span className="block font-normal text-link">
                    {fieldByColumn.has(index) ? `→ ${FIELD_LABELS[fieldByColumn.get(index)!]}` : "not used"}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.slice(0, PREVIEW_ROWS).map((row) => (
              <tr key={row.rowNumber} className={row.blank ? "bg-rail text-muted" : undefined}>
                <td className="tabular-nums">{row.rowNumber}</td>
                <td className="min-w-40">
                  {row.blank ? (
                    <Badge>Blank, skipped</Badge>
                  ) : !usable ? null : (
                    <span className="flex flex-col items-start gap-1 [&>span]:max-w-40 [&>span]:wrap-anywhere [&>span]:whitespace-normal sm:[&>span]:max-w-72">
                      {row.issues.length === 0 ? <Badge tone="success">Ready</Badge> : null}
                      {row.issues.map((issue) => (
                        <Badge key={issue} tone="danger">
                          {issue}
                        </Badge>
                      ))}
                      {lookAlikes.has(String(row.rowNumber)) ? <Badge tone="warning">Look-alike · kept</Badge> : null}
                    </span>
                  )}
                </td>
                {imp.header.map((_, index) => (
                  <td key={index} className={`min-w-24 max-w-72 wrap-anywhere ${fieldByColumn.has(index) ? "" : "text-muted"}`}>
                    {row.cells[index] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {preview.rows.length > PREVIEW_ROWS ? (
        <p className="px-5 py-3 text-sm text-muted">
          Showing the first {PREVIEW_ROWS} of {preview.rows.length} rows. The import counts cover every row.
        </p>
      ) : null}
    </Card>
  );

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
        title={applied ? "Takeoff already imported" : "Import takeoff"}
        description={<span className="wrap-anywhere">{imp.filename} · {imp.rowCount} {imp.rowCount === 1 ? "row" : "rows"} · uploaded by {imp.createdByName} on {formatDateTime(imp.createdAt)}</span>}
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
            Start a new revision on the <Link href={base} className="font-medium underline">package</Link> before importing this file.
          </Callout>
        ) : null}

        {draftLockVersion !== null ? (
          <MappingForm
            projectId={projectId}
            packageId={packageId}
            importId={imp.id}
            expectedVersion={draftLockVersion}
            header={imp.header}
            mapping={mapping}
            mappingErrors={mappingErrors}
            lineCount={lineCount}
            totals={preview.totals}
            lookAlikeCount={lookAlikes.size}
          >
            {previewTable}
          </MappingForm>
        ) : previewTable}
      </div>
    </>
  );
}
