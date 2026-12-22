/**
 * Every word the Live Pilot shows.
 *
 * One file, so the wording can be read as a whole and tested as a whole: a person in construction
 * has to be able to act on each line, and nothing here names a model, a price, an id or a pilot
 * mechanism. Dates are written the way a job sheet writes them.
 */
export const pilotCopy = {
  title: "Live Pilot",
  watching: "Pier is watching the inbox.",
  mailboxUnreachable: "Pier could not reach the mailbox.",
  reading: "Reading the project email.",
  approve: "Approve",
  reject: "Not a project",
  tryAgain: "Try again",
  save: "Save",
  approved: "Approved. Pier is setting up the project.",
  documents: (count: number) => `${count} ${count === 1 ? "document" : "documents"}`,
  from: (sender: string) => `From ${sender}`,
  held: (sender: string) => `A message from ${sender} arrived, but Pier could not confirm who sent it, so it has not been read.`,
  noRule: "Pier has no project rule to match mail against, so it is not reading the inbox yet.",
  withheld: "The mailbox is paused until its storage is healthy again.",
  signIn: {
    title: "Live Pilot",
    label: "Pairing code",
    submit: "Sign in",
    busy: "Signing in…",
    hint: "The code works once and expires in ten minutes.",
    refused: "That code did not work. Check it and try again.",
    elsewhere: "Sign in from the pilot page on this machine.",
  },
  project: {
    details: "Project details",
    packages: "Packages",
    documents: "Documents",
    people: "Who is on it",
    dates: "Key dates",
    missing: "Still needed",
    research: "Market research",
    researchPending: "Pier is looking up current lead times for these packages.",
    researchNone: "No public market research was available for these packages.",
    readingOff: "Pier is not set up to read documents yet, so it has not started on this message.",
    week: (week: number) => `Project week ${week}`,
    need: (week: number, date: string) => `needed week ${week}, ${date}`,
    readiness: (value: string) => readinessWords[value] ?? value,
    depends: (code: string) => `after ${code}`,
    job: (reference: string) => `Job ${reference}`,
    owed: (owedBy: string, due: string) => `${owedBy} · ${due}`,
  },
  work: {
    inquiries: "Trade inquiries",
    preparing: "Pier is preparing the inquiries for the trades on this job.",
    answers: "Answers",
    replyPending: "No trade has answered yet.",
    schedule: "Schedule",
    followThrough: "Still open",
    needsYou: "Needs you",
    nothingNeedsYou: "Nothing needs you right now.",
    changeHeading: (label: string, week: number | null) =>
      week === null ? label : `${label}: project week ${week}`,
    whatChanged: "What changed",
    whatItMeans: "What it means",
    whatIsUnknown: "What is unknown",
    recommendation: "What Pier recommends",
    withDocuments: (names: string[]) => `With ${list(names)}`,
    needed: (week: number) => `needed project week ${week}`,
    lead: (weeks: number, company: string | null) =>
      `${company ? `${company} gave` : "the trade gave"} ${weeks} ${weeks === 1 ? "week" : "weeks"}`,
    waitsOnAPackage: "Waits on another package",
    waitingForLead: "Waiting for a lead time",
    noWeekYet: "No week yet: nothing places the trade's lead time on the schedule.",
    noWeekYetBadge: "No week yet",
    askLead: "lead time in weeks",
    askBasis: "what the lead time runs from",
    askCertainty: "whether it is an estimate or a commitment",
    askExclusions: "what the work leaves out",
    askPrice: "an indicative price and what it is quoted per",
    asks: (items: string[]) => `Asks for ${list(items)}.`,
    eachInquiryAsks: (items: string[]) => `Every request asks for ${list(items)}.`,
    returnBy: (date: string) => `Reply asked by ${formatCalendarDate(date)}`,
    prepared: "Prepared, not sent",
    sent: "Sent",
    answered: "Answered",
    unclear: "Not confirmed — check Sent mail",
    replyArrived: "Reply arrived, not read yet",
    replyArrivedNote: "Their reply has arrived and Pier has not been able to read it yet.",
    gapLead: "no lead time",
    gapBasis: "no point the lead time runs from",
    gapCertainty: "not stated as an estimate or a commitment",
    gapExclusions: "no exclusions given",
    gapPrice: "no price",
    gaps: (items: string[]) => `Not given: ${list(items)}.`,
    comparison: {
      none: "Nobody has answered this package yet.",
      unpriced: "No price was given, so there is nothing to compare.",
      declined: "The firm declined to quote this package.",
      one: "One firm has answered. A comparison needs a second firm on the same work.",
      comparable: "Both firms quoted the same way, so the prices sit side by side.",
      not_like_for_like: "The firms quoted on different bases or left out different work, so their prices "
        + "are not compared. Each is shown as it was stated.",
    },
    allDeclined: (firms: number) =>
      firms === 1 ? "The firm declined to quote this package." : "Every firm asked declined to quote this package.",
    declined: (company: string) => `${company} declined to quote.`,
    declinedReason: (reason: string) => `Reason given: ${reason.replace(/[.\s]+$/, "")}.`,
    declinedNote: (company: string | null) =>
      company ? `${company} declined to quote this package.` : "Every firm asked declined to quote this package.",
    declinedBadge: "Declined",
    offer: (company: string, weeks: number | null, previousWeeks: number | null) =>
      weeks === null ? `${company} gave no lead time.`
        : previousWeeks === null ? `${company} quoted ${weeks} weeks.`
          : `${company} quoted ${weeks} weeks, ${weeks > previousWeeks ? "up" : "down"} from ${previousWeeks}.`,
    price: (amount: string, currency: string, basis: string,
      previous: { amount: string; currency: string; basis: string } | null = null) => {
      const now = `${currency} ${amount} ${basis}`;
      if (!previous) return now;
      const like = previous.currency === currency && previous.basis === basis;
      const was = Number(previous.amount);
      const is = Number(amount);
      return like && Number.isFinite(was) && Number.isFinite(is) && was !== is
        ? `${now}, ${is > was ? "up" : "down"} from ${previous.amount}`
        : `${now}, earlier ${previous.currency} ${previous.amount} ${previous.basis}`;
    },
    basis: (basis: string | null) => basis ? `Counted from ${basis.replace(/^from\s+/i, "")}` : "",
    certainty: (value: string | null) =>
      value === "commitment" ? "Stated as a commitment" : value === "estimate" ? "Stated as an estimate" : "Not stated",
    exclusions: (value: string | null) => value ? `Leaves out: ${value}` : "",
    laterExclusions: (value: string) => `In their later answer it also leaves out: ${value}`,
    notConfirmed: "not confirmed",
    priceCondition: (text: string) => `Price not confirmed: ${text.replace(/[.\s]+$/, "")}.`,
    condition: (text: string) => `Not confirmed: ${text.replace(/[.\s]+$/, "")}.`,
    needBy: (week: number) => `Project week ${week}`,
    onTime: (week: number) => `Lands in project week ${week}, in time.`,
    late: (week: number, exposure: number, needBy: number) =>
      `Lands in project week ${week}, ${exposure} ${exposure === 1 ? "week" : "weeks"} past project week ${needBy}.`,
    waitingLead: "Waiting for the trade's lead time.",
    waitingOn: (label: string) => `The plan starts this after ${label}, so it has no week yet.`,
    changed: (company: string, fromLead: number, toLead: number, fromWeek: number | null, toWeek: number | null) =>
      `${company} moved from ${fromLead} to ${toLead} weeks`
        + (fromWeek !== null && toWeek !== null ? `: project week ${fromWeek} becomes project week ${toWeek}.` : "."),
    means: (label: string, week: number, needBy: number, exposure: number) =>
      `The ${label.toLowerCase()} is now forecast in project week ${week}, ${exposure} `
        + `${exposure === 1 ? "week" : "weeks"} after it is needed in project week ${needBy}.`,
    unknownEstimate: (certainty: string | null) =>
      `${certainty === "commitment" ? "The date is a commitment" : "The date is an estimate"}, `
        + "and nothing in the answer confirms capacity or the mill slot.",
    unknownClaim: (certainty: string | null, claim: string) =>
      `${certainty === "commitment" ? "The date is a commitment" : "The date is an estimate"}, and the `
        + `answer's own condition is unconfirmed: ${claim}.`,
    recommendClaim: (company: string) =>
      `Ask ${company} to confirm that in writing before the window closes, and to say what it needs from us.`,
    recommendEstimate: (company: string) =>
      `Ask ${company} what would move the lead time from an estimate to a commitment.`,
    question: "The question Pier would send",
    approveAndSend: "Approve and send",
    viewMessage: "View message",
    edit: "Edit",
    cancel: "Cancel",
    reject: "Reject",
    sending: "Sending…",
    approvedSchedule: "Approved",
    itemOpen: "Waiting",
    itemAnswered: (date: Date | null) => date ? `Answered ${formatCalendarDate(date.toISOString().slice(0, 10))}` : "Answered",
    exportRegister: "Export register (CSV)",
    records: "Records",
    history: "History",
    sentOn: (date: Date) => `Sent ${formatCalendarDate(date.toISOString().slice(0, 10))}`,
    preparedFor: (company: string) => `To ${company}`,
  },
  history: {
    sent: (company: string, label: string) => `Asked ${company} about the ${label.toLowerCase()}.`,
    answered: (company: string) => `${company} answered.`,
    replyUnread: (company: string) => `${company}'s reply arrived and Pier could not read it yet.`,
    questionReplyUnread: (company: string, label: string) =>
      `${company}'s reply to the follow-up on the ${label.toLowerCase()} arrived and Pier could not read it yet.`,
    declined: (company: string) => `${company} declined to quote.`,
    questionAsked: (company: string, label: string, subject: string) =>
      `Asked ${company} a follow-up on the ${label.toLowerCase()}${subject ? `: ${subject}` : ""}.`,
    questionAnswered: (company: string, label: string) => `${company} answered the follow-up on the ${label.toLowerCase()}.`,
    empty: "Nothing has been asked on this job yet.",
    back: "Back to the job",
  },
} as const;

/** A short English list: "a, b and c". */
function list(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const readinessWords: Record<string, string> = {
  not_started: "not started", schematic: "schematic design", design_development: "design development",
  ready_for_pricing: "ready to price",
};

/** A calendar date as a job sheet writes it, without a time or a timezone. */
export function formatCalendarDate(value: string): string {
  const date = new Date(`${value.slice(0, 10)}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(date);
}
