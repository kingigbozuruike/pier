/**
 * The reply clock of one request: the return-by date frozen into the approved inquiry or
 * follow-up envelope and how far today, or the recorded reply, sits from it. Pure and
 * deterministic: the date is derived from the recorded receipt of the request on the UTC
 * calendar, never from the current clock, so an approval digest stays stable. Nothing here
 * sends, schedules or reminds: it only states where the request stands.
 */
export type ReplyClockState = "awaiting" | "overdue" | "received" | "not_requested" | "nothing_sent";

export interface ReplyClock {
  /** ISO calendar date (UTC) frozen into the request envelope, when one was recorded. */
  returnBy: string | null;
  state: ReplyClockState;
  /** Days from the reference day to the return-by date: positive before, 0 on, negative after. */
  daysBeforeReturnBy: number | null;
  /** When the reply this clock reads was recorded, so an export never shows a reply the clock ignores. */
  replyReceivedAt: Date | null;
  /** Which request this clock measures, so an overdue line cannot be mistaken for the other one. */
  request: "inquiry" | "followup" | null;
  text: string;
}

const DAY = 86_400_000;

/** Five working days, Monday to Friday, with no holiday calendar. */
export const RESPONSE_WINDOW_WORKING_DAYS = 5;

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const day = (value: Date | string) => (typeof value === "string" ? value.slice(0, 10) : isoDay(value));
const plural = (count: number, unit: string) => `${count} ${count === 1 ? unit : `${unit}s`}`;
const requestLabel = { inquiry: "Initial inquiry", followup: "Follow-up" } as const;

/**
 * The return-by date a request drafted from this receipt carries: five working days after the
 * intake message's recorded receipt time (`receivedAt`, UTC), so the same source always yields
 * the same date and a recomputed draft cannot move an approval digest.
 */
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
const blank = { returnBy: null, daysBeforeReturnBy: null, replyReceivedAt: null } as const;

export function replyClock(input: {
  request?: "inquiry" | "followup" | null;
  returnBy?: string | null;
  replyReceivedAt?: Date | null;
  now: Date;
  /** False when the request exists but no send was recorded, so no counterpart was asked. */
  sent?: boolean;
}): ReplyClock {
  const request = input.request ?? null;
  const returnBy = input.returnBy && isoDate.test(input.returnBy) ? input.returnBy : null;
  if (!returnBy) {
    if (request && input.sent === false) {
      return { ...blank, state: "nothing_sent", request, text: "No return-by date: nothing sent" };
    }
    return { ...blank, state: "not_requested", request, text: "No return-by date recorded" };
  }
  const label = request ? `${requestLabel[request]}: ` : "";
  const distance = (reference: string) =>
    Math.round((Date.parse(`${returnBy}T00:00:00Z`) - Date.parse(`${reference}T00:00:00Z`)) / DAY);
  if (input.replyReceivedAt) {
    const days = distance(day(input.replyReceivedAt));
    return { returnBy, state: "received", daysBeforeReturnBy: days, replyReceivedAt: input.replyReceivedAt, request,
      text: `${label}${days === 0 ? "reply received on the return-by date"
        : days > 0 ? `reply received ${plural(days, "day")} before the return-by date`
        : `reply received late · ${plural(-days, "day")} after the return-by date`}` };
  }
  const days = distance(day(input.now));
  if (days >= 0) {
    return { returnBy, state: "awaiting", daysBeforeReturnBy: days, replyReceivedAt: null, request,
      text: `${label}awaiting reply · return by ${returnBy}${days === 0 ? " (today)" : ` (in ${plural(days, "day")})`}` };
  }
  return { returnBy, state: "overdue", daysBeforeReturnBy: days, replyReceivedAt: null, request,
    text: `${label}overdue by ${plural(-days, "day")}` };
}
