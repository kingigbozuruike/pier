/**
 * Copy the research card shows before and after a metered run. Kept apart from the server module so
 * the client bundle never reaches the pool, and pinned in tests/unit/gc-research-copy.test.ts for the
 * states a render cannot reach without a live provider call.
 */
export const researchModes = { search: "Search the web", pasted: "Use pasted sources only" } as const;

export const acceptNoteCopy =
  "Marks this reviewed by you and keeps it as an unverified note until it expires; it feeds nothing.";

export const modeChoiceCopy = "A run does one of these two things, and you pick which:";

/** The same limits the server enforces, stated so the card can name what a click can reserve. */
const maxInputBytes = 48_000;
const maxOutputTokens = 1024;
const maxSearches = 3;
const searchTokenAllowance = 60_000;
const searchMicros = 10_000;

export const researchCeilingMicros = {
  search: (maxInputBytes + searchTokenAllowance * maxSearches) * 3 + maxOutputTokens * 15 + searchMicros * maxSearches,
  pasted: maxInputBytes * 3 + maxOutputTokens * 15,
};

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

/** What one click can reserve, and from which ledger, before the operator commits to it. */
export const researchBoundCopy = (remainingMicros: number | null) => {
  const left = remainingMicros === null ? "the $6.00 ledger" : `the $6.00 ledger (${dollars(remainingMicros)} left)`;
  return `Searching reserves at most ${dollars(researchCeilingMicros.search)} of ${left} and sends your questions`
    + ` plus this project's stored facts; reading pasted text reserves at most ${dollars(researchCeilingMicros.pasted)}`
    + " and sends those plus the text you paste.";
};

/** The empty card after a run that kept nothing, and what happened to the rest. */
export const emptyNotesCopy = (dropped: string | undefined) => dropped
  ? `No research notes for this project yet. The last run dropped ${dropped} for missing or unusable sources.`
  : "No research notes for this project yet.";

/** The citation link: host and the start of the path stay visible, the full URL sits behind it. */
export const citationLabel = (url: string) => {
  const bare = url.replace(/^https?:\/\//, "");
  const [host, ...rest] = bare.split("/");
  const path = rest.join("/");
  // A zero-width space after each slash lets a narrow card wrap between segments, never mid-word.
  return path ? `${host}!\u200B/${path.slice(0, 24).split("/").join("/\u200B")}${path.length > 24 ? "…" : ""}`.replace("!\u200B", "") : host!;
};
