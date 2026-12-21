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
  reading: "Reading the project email.",
  approve: "Approve",
  reject: "Not a project",
  tryAgain: "Try again",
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
} as const;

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
