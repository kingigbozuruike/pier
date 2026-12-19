import { isCalendarDate } from "../dates";
import { projectWeek } from "./schedule";
import type { DocumentReading } from "./reading";

/**
 * The provisional register a project's documents support. Everything here is derived from stored
 * readings: a value appears only with the citation it came from, two documents that disagree keep
 * both values and are flagged, and a week number is computed only from the project's own start date.
 * Nothing is averaged, completed or inferred.
 */
export interface Evidence { documentId: string; document: string; line: number; quote: string }

export type MergedValue<T> =
  | { state: "supported"; value: T; evidence: Evidence[] }
  | { state: "conflicting"; alternatives: { value: T; evidence: Evidence[] }[] }
  | { state: "missing" };

export interface ReadDocument { id: string; filename: string; reading: DocumentReading }
export interface UnreadableDocument { id: string; filename: string; reason: string }
export interface UnreadDocument { id: string; filename: string }

export interface MergedPackage {
  code: string;
  label: string;
  scope: MergedValue<string>;
  quantity: MergedValue<{ value: number; unit: string }>;
  needBy: MergedValue<{ date: string | null; week: number | null }>;
  dependsOn: MergedValue<string>;
  readiness: MergedValue<string>;
  documents: string[];
  ambiguities: string[];
}

export interface ProjectDocumentation {
  startDate: MergedValue<string>;
  projectFields: {
    name: MergedValue<string>; jobReference: MergedValue<string>; location: MergedValue<string>;
    owner: MergedValue<string>; architect: MergedValue<string>;
  };
  packages: MergedPackage[];
  informationNeeded: { text: string; document?: string }[];
  ambiguities: string[];
}

interface Support<T> { value: T; evidence: Evidence[] }
type Picked<T> = { value: T; line: number; quote: string };

const keyOf = (value: unknown) => JSON.stringify(value);

function merge<T>(supports: Support<T>[], key: (value: T) => string = keyOf): MergedValue<T> {
  if (!supports.length) return { state: "missing" };
  const groups = new Map<string, Support<T>>();
  for (const support of supports) {
    const k = key(support.value);
    const existing = groups.get(k);
    if (existing) existing.evidence.push(...support.evidence);
    else groups.set(k, { value: support.value, evidence: [...support.evidence] });
  }
  const values = [...groups.values()];
  return values.length === 1
    ? { state: "supported", value: values[0]!.value, evidence: values[0]!.evidence }
    : { state: "conflicting", alternatives: values };
}

function gather<T>(documents: ReadDocument[], pick: (reading: DocumentReading) => Picked<T> | null): Support<T>[] {
  return documents.flatMap((document) => {
    const picked = pick(document.reading);
    return picked === null ? [] : [{ value: picked.value,
      evidence: [{ documentId: document.id, document: document.filename, line: picked.line, quote: picked.quote }] }];
  });
}

const quoted = (cited: { line: number; quote: string } | null | undefined, value = cited?.quote) =>
  cited && value !== undefined ? { value, line: cited.line, quote: cited.quote } : null;

/**
 * Merge every stored reading for one project into one provisional register. The resulting view is a
 * pure function of the readings and their order, so the same documents always give the same register.
 */
export function mergeReadings(documents: ReadDocument[], unreadable: UnreadableDocument[] = [],
  unread: UnreadDocument[] = []): ProjectDocumentation {
  const projectFields = {
    name: merge(gather(documents, (reading) => quoted(reading.project.name))),
    jobReference: merge(gather(documents, (reading) => quoted(reading.project.jobReference))),
    location: merge(gather(documents, (reading) => quoted(reading.project.location))),
    owner: merge(gather(documents, (reading) => quoted(reading.project.owner))),
    architect: merge(gather(documents, (reading) => quoted(reading.project.architect))),
  };
  const startDate = merge(gather(documents, (reading) => quoted(reading.project.startDate,
    reading.project.startDate?.date)).filter((support) => isCalendarDate(support.value)));
  const start = startDate.state === "supported" ? startDate.value : null;

  const codes = new Set(documents.flatMap((document) => document.reading.packages.map((item) => item.code)));
  const packages: MergedPackage[] = [];
  for (const code of [...codes].sort()) {
    const members = documents.flatMap((document) => document.reading.packages
      .filter((item) => item.code === code).map((item) => ({ document, item })));
    const field = <T>(pick: (item: (typeof members)[number]["item"]) => Picked<T> | null) =>
      merge(members.flatMap(({ document, item }) => {
        const picked = pick(item);
        return picked === null ? [] : [{ value: picked.value,
          evidence: [{ documentId: document.id, document: document.filename, line: picked.line, quote: picked.quote }] }];
      }));
    const scope = field((item) => quoted(item.scope));
    const quantity = field((item) => item.quantity && { value: { value: item.quantity.value, unit: item.quantity.unit },
      line: item.quantity.line, quote: item.quantity.quote });
    const needBy = field((item) => item.needBy && {
      value: { date: item.needBy.date,
        week: item.needBy.week ?? (start && item.needBy.date ? projectWeek(start, item.needBy.date) : null) },
      line: item.needBy.line, quote: item.needBy.quote,
    });
    const dependsOn = field((item) => quoted(item.dependsOn, item.dependsOn?.code));
    const readiness = field((item) => quoted(item.readiness, item.readiness?.state));

    const ambiguities: string[] = [];
    for (const [label, value] of [["scope", scope], ["quantity", quantity], ["need-by date", needBy],
      ["dependency", dependsOn], ["readiness", readiness]] as const) {
      if (value.state === "conflicting") ambiguities.push(`Documents disagree about the ${label}.`);
    }
    if (needBy.state === "supported" && needBy.value.week !== null && needBy.value.date !== null && start) {
      const computed = projectWeek(start, needBy.value.date);
      if (computed !== null && computed !== needBy.value.week) {
        ambiguities.push(`The stated project week does not match its own date (week ${computed}).`);
      }
    }
    if (dependsOn.state === "supported" && !codes.has(dependsOn.value)) {
      ambiguities.push(`Depends on ${dependsOn.value}, which no document names.`);
    }
    packages.push({
      code, label: members[0]!.item.label, scope, quantity, needBy, dependsOn, readiness,
      documents: [...new Set(members.map((member) => member.document.id))], ambiguities,
    });
  }

  const informationNeeded: { text: string; document?: string }[] = [];
  for (const document of documents) {
    for (const text of document.reading.informationNeeded) informationNeeded.push({ text, document: document.filename });
  }
  for (const document of unreadable) informationNeeded.push({ document: document.filename,
    text: `No text could be read, so nothing was extracted: ${document.reason}` });
  for (const document of unread) informationNeeded.push({ document: document.filename,
    text: "Not read yet: read the documents to classify them and propose packages." });
  for (const pkg of packages) {
    if (pkg.scope.state === "missing") informationNeeded.push({ text: `${pkg.label}: the documents state no scope.` });
    if (pkg.quantity.state === "missing") informationNeeded.push({ text: `${pkg.label}: the documents state no quantity.` });
    if (pkg.needBy.state === "missing") informationNeeded.push({ text: `${pkg.label}: the documents state no required-on-site date.` });
    if (pkg.readiness.state === "missing") informationNeeded.push({ text: `${pkg.label}: design readiness is not stated.` });
  }

  const ambiguities: string[] = [];
  if (startDate.state === "missing" && packages.some((pkg) => pkg.needBy.state !== "missing")) {
    ambiguities.push("No project start date is cited, so need-by dates stay calendar dates and no project week is calculated.");
  }
  if (startDate.state === "conflicting") {
    ambiguities.push(`Documents disagree about the project start date (${startDate.alternatives.length} dates).`);
  }
  if (projectFields.name.state === "conflicting") ambiguities.push("Documents disagree about the project name.");
  if (projectFields.jobReference.state === "conflicting") ambiguities.push("Documents disagree about the job reference.");
  for (const pkg of packages) ambiguities.push(...pkg.ambiguities.map((text) => `${pkg.label}: ${text}`));

  return {
    startDate, projectFields, packages,
    informationNeeded: informationNeeded.slice(0, 20),
    ambiguities: [...new Set(ambiguities)].slice(0, 20),
  };
}
