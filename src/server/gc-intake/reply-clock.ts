/**
 * The reply clock of one request: the return-by date frozen into the approved inquiry or
 * follow-up envelope and how far today, or the recorded reply, sits from it. Pure and
 * deterministic: the date is derived from the recorded receipt of the request on the UTC
 * calendar, never from the current clock, so an approval digest stays stable. Nothing here
 * sends, schedules or reminds: it only states where the request stands.
 */
export type ReplyClockState = "awaiting" | "overdue" | "received" | "not_requested";

export interface ReplyClock {
  /** ISO calendar date (UTC) frozen into the request envelope, when one was recorded. */
  returnBy: string | null;
  state: ReplyClockState;
  /** Days from the reference day to the return-by date: positive before, 0 on, negative after. */
  daysBeforeReturnBy: number | null;
  text: string;
}

const DAY = 86_400_000;
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Five working days, Monday to Friday, with no holiday calendar. */
export const RESPONSE_WINDOW_WORKING_DAYS = 5;

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const day = (value: Date | string) => (typeof value === "string" ? value.slice(0, 10) : isoDay(value));
const plural = (count: number, unit: string) => `${count} ${count === 1 ? unit : `${unit}s`}`;

/** Fixed-wording date, so the register and CSV read the same on every machine. */
function formatDay(value: string) {
  return `${Number(value.slice(8, 10))} ${months[Number(value.slice(5, 7)) - 1] ?? ""} ${value.slice(0, 4)}`;
}

/** The return-by date a request drafted from this receipt carries: five working days later, UTC. */
export function returnByDate(receivedAt: Date | string): string {
  const start = typeof receivedAt === "string" ? new Date(receivedAt) : receivedAt;
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  let left = RESPONSE_WINDOW_WORKING_DAYS;
  while (left > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    if (cursor.getUTCDay() !== 0 && cursor.getUTCDay() !== 6) left -= 1;
  }
  return isoDay(cursor);
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

export function replyClock(input: { returnBy?: string | null; replyReceivedAt?: Date | null; now: Date }): ReplyClock {
  const returnBy = input.returnBy && isoDate.test(input.returnBy) ? input.returnBy : null;
  if (!returnBy) {
    return { returnBy: null, state: "not_requested", daysBeforeReturnBy: null, text: "No return-by date recorded" };
  }
  const distance = (reference: string) =>
    Math.round((Date.parse(`${returnBy}T00:00:00Z`) - Date.parse(`${reference}T00:00:00Z`)) / DAY);
  if (input.replyReceivedAt) {
    const days = distance(day(input.replyReceivedAt));
    return { returnBy, state: "received", daysBeforeReturnBy: days,
      text: days === 0 ? "Reply received on the return-by date"
        : days > 0 ? `Reply received ${plural(days, "day")} before the return-by date`
        : `Reply received ${plural(-days, "day")} after the return-by date` };
  }
  const days = distance(day(input.now));
  if (days >= 0) {
    return { returnBy, state: "awaiting", daysBeforeReturnBy: days,
      text: days === 0 ? "Awaiting reply · return by today"
        : `Awaiting reply · return by ${formatDay(returnBy)} (in ${plural(days, "day")})` };
  }
  return { returnBy, state: "overdue", daysBeforeReturnBy: days, text: `Overdue by ${plural(-days, "day")}` };
}
