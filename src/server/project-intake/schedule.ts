import { isCalendarDate } from "../dates";

const day = 86_400_000;

/** Whole UTC days from one calendar date to another; null if either is not a real date. */
export function daysBetween(from: string, to: string): number | null {
  if (!isCalendarDate(from) || !isCalendarDate(to)) return null;
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / day);
}

/**
 * The project week a calendar date falls in, counted from the project's own start date: the first
 * seven days are week 1. Nothing is adjusted for weekends or holidays and a date before the start
 * date has no week. This is the only place a need-by date becomes a week number, so every package
 * is counted the same way.
 */
export function projectWeek(startDate: string, date: string): number | null {
  const days = daysBetween(startDate, date);
  return days === null || days < 0 ? null : Math.floor(days / 7) + 1;
}

/**
 * A procurement start is earlier than the week the package is needed on site. One that equals it, or
 * follows it, is the required week read twice, not a start. The week of a date comes from the project's
 * own start, so the comparison works when one is a date and the other a week.
 */
export function releaseNotBefore(release: { week: number | null; date: string | null },
  need: { week: number | null; date: string | null }, start: string | null) {
  const weekOf = (value: { week: number | null; date: string | null }) =>
    value.week ?? (start && value.date ? projectWeek(start, value.date) : null);
  const left = weekOf(release);
  const right = weekOf(need);
  if (left !== null && right !== null) return left >= right;
  return release.date !== null && need.date !== null && release.date >= need.date;
}
