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

export type PackageCode = "steel" | "metal_deck";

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
const codes = ["steel", "metal_deck"] as const;
type Source = Omit<SourcePointer, "location">;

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
    || csv.rows.length !== codes.length
    || new Set(csv.rows.map((row) => row.cells[0])).size !== codes.length
    || csv.rows.some((row) => row.cells.length !== headings.length || !codes.some((code) => code === row.cells[0])))) {
    csv = null;
  }
  const rows = csv?.rows;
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
    const first = cell(rows?.[0], column, text(limit));
    const second = cell(rows?.[1], column, text(limit));
    if (first.state !== "found") return second.state === "found" && first.state === "missing" ? second : first;
    if (second.state !== "found") return second.state === "missing" ? first : second;
    if (normalizeIdentity(first.value) === normalizeIdentity(second.value)) return first;
    return { state: "conflicting", alternatives: [first, second].map(({ value, source }) => ({ value, source })) };
  };
  return {
    version: "fixture-rules-v1",
    identity: { name: identityField(1, 200), jobReference: identityField(2, 100) },
    packages: codes.map((code) => {
      const row = rows?.find((candidate) => candidate.cells[0] === code);
      return {
        code,
        state: "provisional",
        scope: cell(row, 3, text(200)),
        needByWeek: cell(row, 4, (value) => /^(?:[1-9]|[1-9]\d)$/.test(value) ? Number(value) : null),
        dependsOn: cell(row, 5, (value) => code === "metal_deck" && value === "steel" ? value : null),
        drawingSpec: { state: "unreadable", source: { artifactId: drawing.artifactId,
          providerSourceId: drawing.providerSourceId, location: "Original drawing (not interpreted by fixtures)" } },
      };
    }),
  };
}
