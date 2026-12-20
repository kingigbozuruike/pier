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
