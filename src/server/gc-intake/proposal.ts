import type { ProjectRef } from "../access";
import { AppError } from "../errors";
import { parseCsv, type ParsedCsv } from "../takeoff/csv";

export interface SourcePointer {
  artifactId: string;
  providerSourceId: string;
  location: string;
}

export type ProvisionalFact<T> =
  | { state: "found"; value: T; origin: "source"; certainty: "estimate"; source: SourcePointer }
  | { state: "missing" | "unreadable"; source: SourcePointer }
  | { state: "conflicting"; alternatives: { value: T; source: SourcePointer }[] };

export interface ProjectIdentity {
  name: ProvisionalFact<string>;
  jobReference: ProvisionalFact<string>;
}

/**
 * The source's own token for one trade package. Any package the sheet names is a package here;
 * no fixed list limits which trades a project can carry. A token is lowercase and stable, so it
 * can key a forecast baseline or a register row without being a display name.
 */
export type PackageCode = string;

export const packageCodePattern = /^[a-z][a-z0-9_]{0,63}$/;

export const isPackageCode = (value: string) => packageCodePattern.test(value);

export interface PackageProposal {
  code: PackageCode;
  state: "provisional";
  scope: ProvisionalFact<string>;
  needByWeek: ProvisionalFact<number>;
  dependsOn: ProvisionalFact<PackageCode>;
  drawingSpec: ProvisionalFact<string>;
}

export type ProjectMatch =
  | { state: "proposed_new" }
  | { state: "proposed_link"; candidate: ProjectCandidate }
  | { state: "ambiguous"; reason: "identity_incomplete" | "identity_conflict"; candidates: ProjectCandidate[] };

export interface ProjectCandidate extends ProjectRef {
  matches: ("name" | "jobReference")[];
}

export interface IntakeProposal {
  version: "fixture-rules-v1";
  identity: ProjectIdentity;
  packages: PackageProposal[];
  match: ProjectMatch;
}

const headings = ["package_code", "project_name", "job_reference", "scope", "need_by_week", "depends_on"];
type Source = Omit<SourcePointer, "location">;

/** True when the declared dependencies loop, including through a third package. */
function hasDependencyCycle(rows: { code: string; dependsOn: string }[]) {
  const edges = new Map(rows.filter((row) => row.dependsOn && row.dependsOn !== row.code)
    .map((row) => [row.code, row.dependsOn]));
  for (const code of edges.keys()) {
    const seen = new Set<string>([code]);
    let next = edges.get(code);
    while (next) {
      if (seen.has(next)) return true;
      seen.add(next);
      next = edges.get(next);
    }
  }
  return false;
}

export const normalizeIdentity = (value: string) => value.trim().toLowerCase();

export function interpretFixture(sheet: Source & { bytes: Buffer }, drawing: Source):
  Pick<IntakeProposal, "version" | "identity" | "packages"> {
  let csv: ParsedCsv | null;
  try {
    csv = parseCsv(sheet.bytes);
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== "validation") throw error;
    csv = null;
  }
  if (csv && (csv.header.length !== headings.length || headings.some((heading, index) => heading !== csv?.header[index])
    || csv.rows.length < 1 || csv.rows.length > 40
    || new Set(csv.rows.map((row) => row.cells[0])).size !== csv.rows.length
    || csv.rows.some((row) => row.cells.length !== headings.length || !isPackageCode(row.cells[0]?.trim() ?? "")))) {
    csv = null;
  }
  // A dependency cycle is a structural error, not a fact to interpret: refuse the sheet instead of guessing an order.
  if (csv && hasDependencyCycle(csv.rows.map((row) => ({ code: row.cells[0]!.trim(), dependsOn: row.cells[5]!.trim() })))) {
    csv = null;
  }
  const rows = csv?.rows;
  const codes = new Set((rows ?? []).map((row) => row.cells[0]!.trim()));
  const cell = <T>(row: ParsedCsv["rows"][number] | undefined, column: number, parse: (value: string) => T | null): ProvisionalFact<T> => {
    const source = { artifactId: sheet.artifactId, providerSourceId: sheet.providerSourceId,
      location: row ? `Row ${row.rowNumber}, ${headings[column]}` : "Package sheet" };
    if (!row) return { state: "unreadable", source };
    const value = row.cells[column]!.trim();
    if (!value) return { state: "missing", source };
    const parsed = parse(value);
    return parsed === null ? { state: "unreadable", source }
      : { state: "found", value: parsed, origin: "source", certainty: "estimate", source };
  };
  const text = (limit: number) => (value: string) => value.length <= limit ? value : null;
  const identityField = (column: number, limit: number): ProvisionalFact<string> => {
    // Every row must agree: a sheet whose third row names another project cannot silently drive the link.
    const facts = (rows ?? []).map((row) => cell(row, column, text(limit)));
    if (!facts.length) return cell(undefined, column, text(limit));
    const found = facts.filter((fact) => fact.state === "found");
    const unreadable = facts.find((fact) => fact.state === "unreadable");
    if (!found.length) return facts.find((fact) => fact.state === "missing") ?? unreadable ?? facts[0]!;
    const first = found[0]!;
    const differing = found.find((fact) => normalizeIdentity(fact.value) !== normalizeIdentity(first.value));
    if (differing) return { state: "conflicting", alternatives: [first, differing].map(({ value, source }) => ({ value, source })) };
    return unreadable ?? first;
  };
  return {
    version: "fixture-rules-v1",
    identity: { name: identityField(1, 200), jobReference: identityField(2, 100) },
    packages: (rows ?? []).map((row) => {
      const code = row.cells[0]!.trim();
      return {
        code,
        state: "provisional",
        scope: cell(row, 3, text(200)),
        needByWeek: cell(row, 4, (value) => /^(?:[1-9]|[1-9]\d)$/.test(value) ? Number(value) : null),
        dependsOn: cell(row, 5, (value) => value !== code && codes.has(value) ? value : null),
        drawingSpec: { state: "unreadable", source: { artifactId: drawing.artifactId,
          providerSourceId: drawing.providerSourceId, location: "Original drawing (not interpreted by fixtures)" } },
      } satisfies PackageProposal;
    }),
  };
}
