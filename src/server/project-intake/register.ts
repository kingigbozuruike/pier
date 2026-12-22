import { isCalendarDate } from "../dates";
import { projectWeek, releaseNotBefore } from "./schedule";
import type { DocumentReading, OpenItem } from "./reading";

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

/**
 * A text fact as the document states it. `text` is the extracted value when the document gives one
 * (a name, a place, a scope phrase) and the quote itself when it does not; `extracted` says which, so
 * the screen never prints the same sentence twice.
 */
export interface TextValue { text: string; extracted: boolean }
export interface UnreadableDocument { id: string; filename: string; reason: string }
export interface UnreadDocument { id: string; filename: string }

export interface MergedPackage {
  code: string;
  label: string;
  /** Every name the documents give the package, in the order the documents were read. */
  labels: string[];
  scope: MergedValue<TextValue>;
  quantity: MergedValue<{ value: number; unit: string }>;
  needBy: MergedValue<{ date: string | null; week: number | null }>;
  /** The week procurement may start, when a schedule states it; the forecast works forward from here. */
  releaseStart: MergedValue<{ date: string | null; week: number | null }>;
  dependsOn: MergedValue<string>;
  readiness: MergedValue<string>;
  documents: string[];
  ambiguities: string[];
}

export interface ProjectDocumentation {
  startDate: MergedValue<string>;
  projectFields: {
    name: MergedValue<TextValue>; jobReference: MergedValue<TextValue>; location: MergedValue<TextValue>;
    owner: MergedValue<TextValue>; architect: MergedValue<TextValue>;
  };
  packages: MergedPackage[];
  informationNeeded: { text: string; document?: string }[];
  /** The open design items the documents list, with who owes each and by which project week. */
  openItems: (OpenItem & { document: string })[];
  ambiguities: string[];
}

interface Support<T> { value: T; evidence: Evidence[] }
type Picked<T> = { value: T; line: number; quote: string };

const keyOf = (value: unknown) => JSON.stringify(value);

/**
 * Group what the documents say about one field. By default two values agree when they are identical;
 * `agree` lets a field say that two differently complete statements are the same fact, and then the
 * more complete one is kept with every document's evidence.
 */
function merge<T>(supports: Support<T>[], key: (value: T) => string = keyOf as (value: T) => string,
  agree?: { same: (left: T, right: T) => boolean; richer: (left: T, right: T) => T }): MergedValue<T> {
  if (!supports.length) return { state: "missing" };
  const groups: { key: string; support: Support<T> }[] = [];
  for (const support of supports) {
    const k = key(support.value);
    const existing = groups.find((group) => (agree ? agree.same(group.support.value, support.value) : group.key === k));
    if (existing) {
      existing.support.evidence.push(...support.evidence);
      if (agree) existing.support.value = agree.richer(existing.support.value, support.value);
    } else groups.push({ key: k, support: { value: support.value, evidence: [...support.evidence] } });
  }
  const values = groups.map((group) => group.support);
  return values.length === 1
    ? { state: "supported", value: values[0]!.value, evidence: values[0]!.evidence }
    : { state: "conflicting", alternatives: values };
}

type DatedWeek = { date: string | null; week: number | null };
/** A week with no date and the same week with its date say one thing; two different dates or weeks do not. */
const sameDatedWeek = {
  same: (left: DatedWeek, right: DatedWeek) => {
    const weeks = left.week !== null && right.week !== null;
    const dates = left.date !== null && right.date !== null;
    return (weeks || dates) && (!weeks || left.week === right.week) && (!dates || left.date === right.date);
  },
  richer: (left: DatedWeek, right: DatedWeek): DatedWeek => ({ date: left.date ?? right.date, week: left.week ?? right.week }),
};

function gather<T>(documents: ReadDocument[], pick: (reading: DocumentReading) => Picked<T> | null): Support<T>[] {
  return documents.flatMap((document) => {
    const picked = pick(document.reading);
    return picked === null ? [] : [{ value: picked.value,
      evidence: [{ documentId: document.id, document: document.filename, line: picked.line, quote: picked.quote }] }];
  });
}

const textKey = (value: TextValue) => value.text.trim().toLowerCase();

/** Collapse scope wordings that contain one another onto the longest, keeping every document's evidence. */
function containedScopes(supports: Support<TextValue>[]): Support<TextValue>[] {
  const longest = [...supports].sort((left, right) => right.value.text.length - left.value.text.length);
  const canonical: TextValue[] = [];
  return supports.map((support) => {
    const mine = textKey(support.value);
    const target = longest.find((other) => textKey(other.value).includes(mine))!.value;
    const known = canonical.find((value) => textKey(value) === textKey(target));
    if (!known) canonical.push(target);
    return { value: known ?? target, evidence: support.evidence };
  });
}
const quoted = (cited: { line: number; quote: string; text: string | null } | null | undefined) =>
  cited ? { value: { text: cited.text ?? cited.quote, extracted: cited.text !== null }, line: cited.line, quote: cited.quote } : null;

/**
 * Merge every stored reading for one project into one provisional register. The resulting view is a
 * pure function of the readings and their order, so the same documents always give the same register.
 */
/**
 * Which document speaks first for a package. A package list, a program or a schedule states what is
 * to be bought; a narrative or a specification describes design intent. When two of them name a
 * package's scope differently, the one that lists packages is the one the inquiry quotes, and the
 * disagreement is still reported as an ambiguity.
 */
const sourcePriority: Record<DocumentReading["documentType"], number> = {
  package_list: 0, procurement_register: 0, program: 1, schedule: 2, specification: 3, schematic: 4,
  correspondence: 5, other: 6,
};

export function mergeReadings(documents: ReadDocument[], unreadable: UnreadableDocument[] = [],
  unread: UnreadDocument[] = []): ProjectDocumentation {
  const ordered = [...documents].sort((left, right) =>
    sourcePriority[left.reading.documentType] - sourcePriority[right.reading.documentType]);
  documents = ordered;
  const projectFields = {
    name: merge<TextValue>(gather(documents, (reading) => quoted(reading.project.name)), textKey),
    jobReference: merge<TextValue>(gather(documents, (reading) => quoted(reading.project.jobReference)), textKey),
    location: merge<TextValue>(gather(documents, (reading) => quoted(reading.project.location)), textKey),
    owner: merge<TextValue>(gather(documents, (reading) => quoted(reading.project.owner)), textKey),
    architect: merge<TextValue>(gather(documents, (reading) => quoted(reading.project.architect)), textKey),
  };
  const startDate = merge(gather(documents, (reading) => reading.project.startDate && {
    value: reading.project.startDate.date, line: reading.project.startDate.line, quote: reading.project.startDate.quote,
  }).filter((support) => isCalendarDate(support.value)));
  const start = startDate.state === "supported" ? startDate.value : null;

  const codes = new Set(documents.flatMap((document) => document.reading.packages.map((item) => item.code)));
  const packages: MergedPackage[] = [];
  for (const code of [...codes].sort()) {
    const members = documents.flatMap((document) => document.reading.packages
      .filter((item) => item.code === code).map((item) => ({ document, item })));
    const field = <T>(pick: (item: (typeof members)[number]["item"]) => Picked<T> | null,
      key: (value: T) => string = keyOf as (value: T) => string, agree?: Parameters<typeof merge<T>>[2]) =>
      merge(members.flatMap(({ document, item }) => {
        const picked = pick(item);
        return picked === null ? [] : [{ value: picked.value,
          evidence: [{ documentId: document.id, document: document.filename, line: picked.line, quote: picked.quote }] }];
      }), key, agree);
    // Documents word a scope at different lengths ("Roof assembly" in a schedule, "Roof assembly and roof
    // accessories" in the program). A wording that is contained in another is the same scope said
    // shorter, so the longer one stands; only wordings that do not contain each other disagree.
    const scope = merge<TextValue>(containedScopes(members.flatMap(({ document, item }) => {
      const picked = quoted(item.scope);
      return picked === null ? [] : [{ value: picked.value,
        evidence: [{ documentId: document.id, document: document.filename, line: picked.line, quote: picked.quote }] }];
    })), textKey);
    const quantity = field((item) => item.quantity && { value: { value: item.quantity.value, unit: item.quantity.unit },
      line: item.quantity.line, quote: item.quantity.quote });
    const needBy = field((item) => item.needBy && {
      value: { date: item.needBy.date,
        week: item.needBy.week ?? (start && item.needBy.date ? projectWeek(start, item.needBy.date) : null) },
      line: item.needBy.line, quote: item.needBy.quote,
    }, undefined, sameDatedWeek);
    const releaseField = field((item) => item.releaseStart ? {
      value: { date: item.releaseStart.date,
        week: item.releaseStart.week ?? (start && item.releaseStart.date ? projectWeek(start, item.releaseStart.date) : null) },
      line: item.releaseStart.line, quote: item.releaseStart.quote,
    } : null, undefined, sameDatedWeek);
    // A release at or after the required-on-site week is that week read twice; the project's own start
    // makes a date and a week comparable here even when the two came from different documents.
    const releaseStart: typeof releaseField = releaseField.state === "supported" && needBy.state === "supported"
      && releaseNotBefore(releaseField.value, needBy.value, start) ? { state: "missing" } : releaseField;
    const dependsOn = field((item) => item.dependsOn && {
      value: item.dependsOn.code, line: item.dependsOn.line, quote: item.dependsOn.quote,
    });
    const readiness = field((item) => item.readiness && {
      value: item.readiness.state, line: item.readiness.line, quote: item.readiness.quote,
    });

    const ambiguities: string[] = [];
    for (const [label, value] of [["scope", scope], ["quantity", quantity], ["need-by date", needBy],
      ["dependency", dependsOn], ["readiness", readiness]] as const) {
      if (value.state === "conflicting") ambiguities.push(`Documents disagree about the ${label}.`);
    }
    if (members.some((member) => member.item.needBy?.ambiguous)) {
      ambiguities.push("The quoted source carries several dates and does not say which is the required-on-site date.");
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
      code, label: members[0]!.item.label, labels: [...new Set(members.map((member) => member.item.label))], scope, quantity, needBy, releaseStart, dependsOn, readiness,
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
  // One line per package rather than one per missing field, so a document with little detail does
  // not fill the list with four near-identical entries.
  for (const pkg of packages) {
    const absent = [
      pkg.scope.state === "missing" ? "scope" : null,
      pkg.quantity.state === "missing" ? "quantity" : null,
      pkg.needBy.state === "missing" ? "required-on-site date" : null,
      pkg.needBy.state === "supported" && pkg.needBy.value.date === null && pkg.needBy.value.week === null
        ? "required-on-site date" : null,
      pkg.readiness.state === "missing" ? "design readiness" : null,
    ].filter((field): field is string => field !== null);
    if (absent.length) {
      informationNeeded.push({ text: `${pkg.label}: the documents state no ${new Intl.ListFormat("en", {
        type: "disjunction" }).format(absent)}.` });
    }
  }

  // The same item is often named by two documents. The entry that says who owes it and by when is the
  // one worth showing, whichever document was read first; otherwise the first one stands.
  const owed = (item: { owner: string | null; week: number | null }) => (item.owner ? 1 : 0) + (item.week !== null ? 1 : 0);
  const merged = new Map<string, OpenItem & { document: string }>();
  for (const document of documents) {
    for (const item of document.reading.openItems ?? []) {
      const key = (item.reference ?? item.text).toLowerCase();
      const held = merged.get(key);
      if (!held || owed(item) > owed(held)) merged.set(key, { ...item, document: document.filename });
    }
  }
  const openItems = [...merged.values()].slice(0, 24);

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
    informationNeeded: informationNeeded.slice(0, 20), openItems,
    ambiguities: [...new Set(ambiguities)].slice(0, 20),
  };
}
