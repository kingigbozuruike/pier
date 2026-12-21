import { INITIAL_ACTION_STATE, type ActionState } from "../action-state";
import { inboxCopy } from "../../components/gc-intake/live-intake-copy";

const conflict = /changed|stale|uncertain|different thread|unavailable|not approvable|already/i;

/**
 * A failed read says what happened and what the operator can do next, rather than the reason a provider
 * or the pilot store gave: a connection Pier cannot open and a row that has expired both need a next
 * step, not a diagnostic. Anything this module does not recognise is passed through unchanged, so a
 * real refusal is never flattened into a friendly sentence.
 */
/** A schema refusal arrives as a JSON issue list; the operator needs the step, not the schema. */
const schemaIssue = (message: string) => /^\s*\[/.test(message) && /"code"|"message"|"path"/.test(message);

export function inboxFailure(error: unknown): ActionState {
  const message = error instanceof Error ? error.message : "";
  if (schemaIssue(message)) {
    return { ...INITIAL_ACTION_STATE, message: inboxCopy.failureUnreadable, conflict: false };
  }
  if (/^Offline interpretation returned no verified proposal$/.test(message)) {
    // The stage and rule that refused the model's answer, never its content, so the server log can say why.
    const diagnostic = (error as { diagnostic?: unknown }).diagnostic;
    if (typeof diagnostic === "string") console.error("Live intake not verified:", diagnostic);
    return { ...INITIAL_ACTION_STATE, message: inboxCopy.failureUnverified, conflict: false };
  }
  if (/^Attachment unreadable: /.test(message)) {
    return { ...INITIAL_ACTION_STATE,
      message: `Pier couldn't read the attachment “${message.slice("Attachment unreadable: ".length)}”, so nothing `
        + "was recorded. Open it in Gmail, check the file, then try again.", conflict: false };
  }
  if (/credential could not be opened|mailbox is not connected|provider unavailable|configuration is incomplete|not configured/i.test(message)) {
    return { ...INITIAL_ACTION_STATE, message: inboxCopy.failureConnection, conflict: false };
  }
  // Only the store's own "this row is gone" refusals: a digest mismatch quotes the same words and must
  // keep its own message, because it is the operator's error and not a missing row.
  if (/not retained for review|pilot item unavailable|retained message unavailable|no longer stored|inbox row has expired/i
    .test(message)) {
    return { ...INITIAL_ACTION_STATE, message: inboxCopy.failureNotStored, conflict: false };
  }
  return { ...INITIAL_ACTION_STATE, message: message || "The live action did not complete.", conflict: conflict.test(message) };
}
