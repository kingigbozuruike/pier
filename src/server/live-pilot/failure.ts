import { isMailboxBusy } from "../gc-intake/mailbox-busy";
import { pilotCopy } from "./copy";

/**
 * What a person sees when a step could not finish: one plain sentence and no diagnostic. The provider's
 * or the store's own reason goes to the server log, where it is useful, rather than onto the screen,
 * where it is not. Anything this module does not recognise still gets a sentence a person can act on.
 */
export function pilotFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (isMailboxBusy(error)) return "Pier is busy with the mailbox right now. Nothing was lost; try again in a moment.";
  if (mailboxNeedsAPerson(error) || providerOutage(error)) return pilotCopy.mailboxUnreachable;
  console.error("Live Pilot step failed:", message, (error as { diagnostic?: unknown })?.diagnostic ?? "");
  if (/credential could not be opened|mailbox is not connected|provider unavailable|not configured|unavailable/i
    .test(message)) return pilotCopy.mailboxUnreachable;
  if (/^Attachment unreadable: /i.test(message)) return "Pier could not read one of the documents, so it has not used them yet.";
  if (/no verified proposal|no source-backed project identity|could not find/i.test(message)) {
    return "Pier could not find the project in that message.";
  }
  if (/expired|no longer stored|not retained/i.test(message)) return "That message is no longer held. Check the inbox again.";
  if (/budget|ceiling|halted/i.test(message)) return "Pier has reached its limit for reading messages this month.";
  if (/call failed: usage unknown/i.test(message)) return "Pier lost its connection while reading that message.";
  // The retry is the button under this sentence, so the sentence does not ask for it twice.
  return "Pier could not finish reading that message.";
}

const providerStatus = (error: unknown) => {
  const { status, reason } = (error ?? {}) as { status?: unknown; reason?: unknown };
  return { status: typeof status === "number" ? status : null, reason: typeof reason === "string" ? reason : "" };
};

/** Gmail asking the caller to slow down: a 429, or a 403 whose reason is a rate or quota limit. */
const gmailRateLimited = (error: unknown) => {
  const { status, reason } = providerStatus(error);
  return status === 429 || (status === 403 && /rate|quota/i.test(reason));
};

/** Gmail itself failing or asking the caller to slow down: it passes, and costs the message nothing. */
const providerOutage = (error: unknown) => {
  const { status } = providerStatus(error);
  return gmailRateLimited(error) || (status !== null && status >= 500);
};

/** The mailbox cannot be used until a person reconnects or configures it: waiting does not help. */
export function mailboxNeedsAPerson(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/credential could not be opened|mailbox is not connected|not configured/i.test(message)) return true;
  const { status } = providerStatus(error);
  return (status === 401 || status === 403) && !gmailRateLimited(error);
}

/**
 * A failure that says nothing about the message itself: the mailbox is busy, the mailbox or the store was
 * unavailable for a moment, the retention lease was not healthy. Before the
 * model has been called it costs nothing, so the step is tried again on a later pass instead of being
 * counted as an attempt. A mailbox that needs a person is the same for the message, and the screen says so
 * separately (`recordMailboxTrouble`).
 */
export function isTransientFailure(error: unknown) {
  if (isMailboxBusy(error) || mailboxNeedsAPerson(error)) return true;
  if (providerOutage(error)) return true;
  const message = error instanceof Error ? error.message : "";
  return /retention is not healthy|retention sweep|provider unavailable|timed out|timeout|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|rate limit|too many requests|temporar/i
    .test(message);
}
