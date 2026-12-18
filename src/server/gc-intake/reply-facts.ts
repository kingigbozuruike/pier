import { AppError } from "../errors";
import { parseCsv, type ParsedCsv } from "../takeoff/csv";
import type { PackageCode, SourcePointer } from "./proposal";

export type ReplyFact<T> =
  | { state: "found"; value: T; source: SourcePointer }
  | { state: "missing" | "unreadable"; source: SourcePointer }
  | { state: "conflicting"; alternatives: { value: T; source: SourcePointer }[] };

export interface ReplyPackageFacts {
  code: PackageCode;
  leadWeeks: ReplyFact<number>;
  basis: ReplyFact<string>;
  certainty: ReplyFact<"estimate" | "commitment">;
  exclusions: ReplyFact<string>;
}

export interface ReplySnapshot {
  parser: "synthetic-trade-sheet-v1";
  packages: ReplyPackageFacts[];
}

type Source = Omit<SourcePointer, "location">;
const headings = ["package_code", "lead_weeks", "lead_time_basis", "certainty", "exclusions"];

export function readSyntheticReplyFacts(
  codes: PackageCode[],
  original: Source,
  sheet: (Source & { bytes: Buffer }) | undefined,
): ReplySnapshot {
  let csv: ParsedCsv | undefined;
  if (sheet) {
    try {
      csv = parseCsv(sheet.bytes);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "validation") throw error;
    }
  }
  if (csv && (csv.delimiter !== "," || csv.header.length !== headings.length
    || headings.some((heading, index) => heading !== csv?.header[index])
    || csv.rows.length > 12 || csv.rows.some(({ cells }) =>
      cells.length !== headings.length || !codes.some((code) => code === cells[0])))) csv = undefined;

  const source = sheet ? { artifactId: sheet.artifactId, providerSourceId: sheet.providerSourceId } : original;
  const field = <T>(code: PackageCode, column: number, parse: (text: string) => T | null): ReplyFact<T> => {
    if (!sheet) return { state: "missing", source: { ...source, location: "No fixture reply sheet provided" } };
    if (!csv) return { state: "unreadable", source: { ...source, location: "Fixture reply sheet" } };
    const found = new Map<T, SourcePointer>();
    let unreadable: SourcePointer | undefined;
    let missing: SourcePointer | undefined;
    for (const row of csv.rows.filter(({ cells }) => cells[0] === code)) {
      const pointer = { ...source, location: `Row ${row.rowNumber}, ${headings[column]}` };
      const raw = row.cells[column]!.trim();
      if (!raw) { missing ??= pointer; continue; }
      const value = parse(raw);
      if (value === null) { unreadable ??= pointer; continue; }
      if (!found.has(value)) found.set(value, pointer);
    }
    const alternatives = [...found].map(([value, source]) => ({ value, source }));
    if (alternatives.length > 1) return { state: "conflicting", alternatives };
    if (unreadable) return { state: "unreadable", source: unreadable };
    const first = alternatives[0];
    return first ? { state: "found", ...first }
      : { state: "missing", source: missing ?? { ...source, location: `No ${code} row in the reply sheet` } };
  };
  const boundedText = (value: string) => value.length <= 200 ? value : null;
  return {
    parser: "synthetic-trade-sheet-v1",
    packages: codes.map((code) => ({
      code,
      leadWeeks: field(code, 1, (value) => /^[1-9]\d{0,2}$/.test(value) && Number(value) <= 156 ? Number(value) : null),
      basis: field(code, 2, boundedText),
      certainty: field(code, 3, (value) => value === "estimate" || value === "commitment" ? value : null),
      exclusions: field(code, 4, boundedText),
    })),
  };
}
