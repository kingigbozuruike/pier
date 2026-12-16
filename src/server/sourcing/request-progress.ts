/** Where each approved request stands, so a send problem is never counted as a supplier reply. */
export type RequestState = "replied" | "waiting" | "overdue" | "send_failed" | "send_uncertain";

const REPLIED = new Set(["quote_received", "no_bid", "needs_review"]);

export function requestState(message: { status: string; reply_status: string | null }): RequestState {
  if (message.reply_status && REPLIED.has(message.reply_status)) return "replied";
  if (message.status === "uncertain" || message.reply_status === "uncertain") return "send_uncertain";
  if (["failed", "bounced"].includes(message.status) || ["failed", "bounced"].includes(message.reply_status ?? "")) return "send_failed";
  if (message.reply_status === "overdue") return "overdue";
  return "waiting";
}

export function summarizeRequests<T extends { status: string; reply_status: string | null }>(messages: T[]) {
  const states = messages.map((message) => ({ message, state: requestState(message) }));
  const count = (state: RequestState) => states.filter((s) => s.state === state).length;
  return {
    total: messages.length,
    replied: count("replied"),
    waiting: count("waiting"),
    overdue: count("overdue"),
    sendProblems: states.filter((s) => s.state === "send_failed" || s.state === "send_uncertain"),
  };
}
