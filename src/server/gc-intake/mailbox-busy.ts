/**
 * The mailbox is held by another step of the same binding, so nothing was attempted: not a read, not a
 * send, not a check. Raised only where the lock is taken, before the guarded work starts, which is what
 * lets a caller treat it as "not now" — a read is tried again on a later pass, and a send that has not
 * been submitted is released rather than marked uncertain.
 */
export class MailboxBusyError extends Error {
  constructor() {
    super("Gmail mailbox operation in progress");
    this.name = "MailboxBusyError";
  }
}

export const isMailboxBusy = (error: unknown): error is MailboxBusyError =>
  error instanceof MailboxBusyError || (error instanceof Error && error.name === "MailboxBusyError");
