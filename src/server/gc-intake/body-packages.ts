import { isPackageCode } from "./proposal";

/** The one body shape read from a message: the same six columns the fixture package sheet uses. */
const bodyHeadings = ["package_code", "project_name", "job_reference", "scope", "need_by_week", "depends_on"];

export interface BodyPackage {
  code: string;
  scope: string | null;
  needByWeek: number | null;
  dependsOn: string | null;
  /** Where the row sits in the message body, so the operator can check it. */
  location: string;
}

export type BodyPackageTable =
  | { state: "found"; /** The one artifact the rows came from, named for the operator. */ source?: string;
      packages: BodyPackage[] }
  | { state: "not_read"; reason: string };

const cells = (line: string) => line.split(",").map((cell) => cell.trim());

function hasCycle(packages: BodyPackage[]) {
  const edges = new Map(packages.filter((item) => item.dependsOn && item.dependsOn !== item.code)
    .map((item) => [item.code, item.dependsOn!]));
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

/**
 * Read the one package table out of the readable artifacts of a message: the body and, when they
 * were read, its attachments. Each artifact is scanned by the same deterministic reader; two tables
 * in one message is reported as not read rather than picking one.
 */
export function readPackageTableFromSources(sources: { artifact: string; text: string }[]): BodyPackageTable {
  const found: { source: string; packages: BodyPackage[] }[] = [];
  let reason: string | null = null;
  for (const source of sources) {
    const table = readBodyPackageTable(source.text);
    if (table.state === "found") {
      found.push({ source: source.artifact, packages: table.packages.map((row) => ({
        ...row, location: `${source.artifact} · ${row.location.replace(/^Body line /, "line ")}` })) });
    } else if (reason === null) reason = `${source.artifact}: ${table.reason}`;
  }
  if (found.length > 1) {
    return { state: "not_read", reason: `${new Intl.ListFormat("en", { type: "conjunction" })
      .format(found.map((item) => item.source))} both carry a package table. None is used: reject this intake or ask `
      + "for one source with a single table." };
  }
  return found.length ? { state: "found", source: found[0]!.source, packages: found[0]!.packages }
    : { state: "not_read", reason: reason ?? "No explicit package table in the message body" };
}

/**
 * Read a package table out of a message body, deterministically: the exact six-column header,
 * then consecutive rows with a valid package token and a whole number of weeks. Anything else —
 * no header, a malformed row, a duplicate code, a dependency loop — is reported as not read
 * instead of guessed. No model is involved in this step.
 */
export function readBodyPackageTable(body: string): BodyPackageTable {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => {
    const cellsHere = cells(line);
    return cellsHere.length === bodyHeadings.length
      && bodyHeadings.every((heading, index) => cellsHere[index]!.toLowerCase() === heading);
  });
  if (start < 0) return { state: "not_read", reason: "No explicit package table in the message body" };
  const packages: BodyPackage[] = [];
  const seen = new Set<string>();
  for (let index = start + 1; index < lines.length && packages.length < 40; index += 1) {
    const line = lines[index]!;
    const row = cells(line);
    if (row.length !== bodyHeadings.length) break;
    const code = row[0]!.toLowerCase();
    if (!isPackageCode(code)) break;
    if (seen.has(code)) return { state: "not_read", reason: `The body names package ${code} more than once` };
    const weeks = row[4]!;
    if (weeks && !/^(?:[1-9]|[1-9]\d)$/.test(weeks)) {
      return { state: "not_read", reason: `Row ${index + 1} has an unreadable need-by week` };
    }
    seen.add(code);
    packages.push({ code, scope: row[3] || null, needByWeek: weeks ? Number(weeks) : null,
      dependsOn: row[5]?.toLowerCase() || null, location: `Body line ${index + 1}` });
  }
  if (!packages.length) return { state: "not_read", reason: "The package table in the body has no rows" };
  if (hasCycle(packages)) return { state: "not_read", reason: "The package table in the body has a dependency loop" };
  return { state: "found", packages };
}

