/**
 * The exact body of a preliminary trade inquiry, composed from the facts the project's own documents
 * cite. Every sentence is code, not a model: each fact is stated once, nothing is added that the
 * documents do not state, and no source file, line number or internal reconciliation reaches the
 * trade. The questions are the ones the reply reader can read back.
 */
export interface InquiryGrounding {
  projectName: string;
  jobReference: string | null;
  packageLabel: string;
  packageCode: string;
  /** The scope line the documents cite for this package. */
  scope: string;
  /** The date or project week the documents require the package on site. */
  needBy: string | null;
  /** How far the design has developed, in the reader's own words. */
  readiness: string | null;
  dependsOn: string | null;
  /** What the documents still leave open for this package; the trade is told about these. */
  informationNeeded: string[];
  counterpart: { company: string; contactName: string; trade: string };
  documentNames: string[];
  returnBy: string;
  /** The lines the message is signed with: the sender's own name and firm, or none when Pier holds no real ones. */
  signature?: string[];
}

const readinessLabels: Record<string, string> = {
  not_started: "not started", schematic: "schematic design", design_development: "design development",
  ready_for_pricing: "ready for pricing",
};

export const readinessLabel = (value: string | null) => value ? readinessLabels[value] ?? value.replaceAll("_", " ") : null;

const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];

/** A calendar date the way a person writes it: 29 November 2027. Anything that is not a date is returned as it is. */
export function longDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const month = match ? months[Number(match[2]) - 1] : undefined;
  return match && month ? `${Number(match[3])} ${month} ${match[1]}` : value;
}

/** "week 48 (2027-11-29)" as "Project week 48 (29 November 2027)"; a bare week or a bare date keeps its own form. */
export function needByLabel(value: string) {
  const both = /^week (\d+) \((\d{4}-\d{2}-\d{2})\)$/.exec(value);
  if (both) return `Project week ${both[1]} (${longDate(both[2]!)})`;
  const week = /^week (\d+)$/.exec(value);
  return week ? `Project week ${week[1]}` : longDate(value);
}

const reference = /^[A-Z]{1,4}-\d{1,4}\b/;

/** One line per open item: the same reference, or the same words, is one item however many places listed it. */
export function distinctOpenItems(items: string[]) {
  const seen = new Set<string>();
  return items.map((item) => item.replace(/\s+/g, " ").trim()).filter((item) => {
    const key = (reference.exec(item)?.[0] ?? item.replace(/[.\s]+$/, "")).toLowerCase();
    if (!item || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const sentence = (text: string) => text.replace(/[.\s]+$/, "");

/**
 * Who we are and the job, the package and its scope, what is still open that affects this trade, what
 * we need and by when. The five lines of questions are code, so every inquiry asks exactly what the
 * reply reader can read back.
 */
export function composeInquiryBody(grounding: InquiryGrounding) {
  const readiness = readinessLabel(grounding.readiness);
  const open = distinctOpenItems(grounding.informationNeeded).slice(0, 4);
  const first = grounding.counterpart.contactName.trim().split(/\s+/)[0];
  const project = `${grounding.projectName}${grounding.jobReference ? ` (${grounding.jobReference})` : ""}`;
  return [
    first ? `Hello ${first},` : "Hello,",
    "",
    `We are the general contractor on ${project}. We are asking ${grounding.counterpart.company} for a preliminary `
      + `lead time and an indicative budget for the ${grounding.packageLabel} package`
      + `${grounding.documentNames.length ? ", and the project documents are attached" : ""}.`,
    "",
    `Scope: ${sentence(grounding.scope)}`,
    ...(grounding.needBy ? [`Required on site: ${needByLabel(grounding.needBy)}`] : []),
    ...(readiness ? [`Design status: ${readiness}`] : []),
    ...(grounding.dependsOn ? [`Depends on: ${grounding.dependsOn} being released first`] : []),
    ...(open.length ? ["", "Still open and affecting this package:", ...open.map((item) => `- ${sentence(item)}`)] : []),
    "",
    `Please reply in this thread by ${longDate(grounding.returnBy)}, or say if you cannot, with one line for each item:`,
    "Lead weeks: the number of weeks",
    "Lead basis: what starts the lead time",
    "Certainty: estimate or commitment",
    "Exclusions: anything your figure leaves out",
    "Price (optional, indicative only): amount, currency and per what",
    "",
    "This is a preliminary inquiry, not an RFQ, order or authorization to proceed.",
    ...(grounding.signature?.length ? ["", "Thank you,", ...grounding.signature] : []),
  ].join("\r\n");
}
