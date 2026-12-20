import { isCalendarDate } from "../dates";

/**
 * Dates are read from the quote itself, not from the model's formatting. A document may write
 * `2028-09-01`, `1 September 2028`, `Sept 1, 2028` or just `week 48`; the parser accepts the forms a
 * project document actually uses and returns nothing when the text holds no date or week. A model
 * value is only ever accepted when it agrees with what its own quote says.
 */
const months: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9,
  october: 10, november: 11, december: 12, jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const monthPattern = "(?:January|February|March|April|May|June|July|August|September|October|November|December|" +
  "Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\\b\\.?";

const pad = (value: number) => String(value).padStart(2, "0");

function calendar(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const value = `${year}-${pad(month)}-${pad(day)}`;
  return isCalendarDate(value) ? value : null;
}

const monthOf = (name: string) => months[name.replace(/\.$/, "").toLowerCase()] ?? null;

/**
 * Every written date in the text, in the order they appear, as calendar dates. A row that carries a
 * procurement start and a required-on-site date has two, and the model's own value says which it means.
 */
export interface DateMatch { date: string; index: number; end: number }

/** Every written date with its position, so a field can tell which one the sentence is about. */
export function dateMatchesInQuote(quote: string): DateMatch[] {
  const found: DateMatch[] = [];
  for (const match of quote.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const value = calendar(Number(match[1]), Number(match[2]), Number(match[3]));
    if (value) found.push({ date: value, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  const dayFirst = new RegExp(`\\b(\\d{1,2})\\s+(${monthPattern})\\s*,?\\s*(\\d{4})\\b`, "gi");
  for (const match of quote.matchAll(dayFirst)) {
    const month = monthOf(match[2]!);
    const value = month === null ? null : calendar(Number(match[3]), month, Number(match[1]));
    if (value) found.push({ date: value, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  const monthFirst = new RegExp(`\\b(${monthPattern})\\s+(\\d{1,2})\\s*,?\\s*(\\d{4})\\b`, "gi");
  for (const match of quote.matchAll(monthFirst)) {
    const month = monthOf(match[1]!);
    const value = month === null ? null : calendar(Number(match[3]), month, Number(match[2]));
    if (value) found.push({ date: value, index: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  const seen = new Set<string>();
  return found.filter((item) => seen.has(`${item.date}:${item.index}`) ? false : (seen.add(`${item.date}:${item.index}`), true))
    .sort((a, b) => a.index - b.index);
}

export function datesInQuote(quote: string): string[] {
  return [...new Set(dateMatchesInQuote(quote).map((item) => item.date))];
}

export const dateInQuote = (quote: string): string | null => datesInQuote(quote)[0] ?? null;

/** Every stated project week, e.g. "week 48" or "Week 48". */
export function weeksInQuote(quote: string): number[] {
  const weeks = [...quote.matchAll(/\bweek\s*#?\s*(\d{1,3})\b/gi)]
    .map((match) => Number(match[1])).filter((week) => week >= 1 && week <= 156);
  return [...new Set(weeks)];
}

export const weekInQuote = (quote: string): number | null => weeksInQuote(quote)[0] ?? null;

/**
 * Which date a sentence is about when it carries several. A required-on-site date follows words like
 * "required", "need", "install" or "on site"; a project start follows "notice to proceed", "start" or
 * "commence". When the words do not say, the answer is null: Pier does not take the first date and
 * hope.
 */
export type DateHint = "need_by" | "start";
const hints: Record<DateHint, RegExp> = {
  // A bare "site" or "deliver" is not evidence of a required-on-site date: "site handover" and
  // "deliver the design" are different milestones.
  need_by: /(required|need|install|on[ -]?site|onsite)/i,
  start: /(notice to proceed|\bntp\b|start|commence|begin|award|execut)/i,
};

export function dateByHint(quote: string, hint: DateHint): string | null {
  const matches = dateMatchesInQuote(quote);
  if (matches.length <= 1) return matches[0]?.date ?? null;
  // Only the words between the previous date and this one count, so a sentence about one date
  // cannot lend its meaning to the next.
  const matching = matches.filter((item, position) => {
    const previous = position ? matches[position - 1]!.end : 0;
    return hints[hint].test(quote.slice(Math.max(previous, item.index - 60), item.index));
  });
  return matching.length === 1 ? matching[0]!.date : null;
}
