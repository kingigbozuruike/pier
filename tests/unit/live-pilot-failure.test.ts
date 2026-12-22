import { describe, expect, it } from "vitest";
import { isMailboxBusy, MailboxBusyError } from "../../src/server/gc-intake/mailbox-busy";
import { isTransientFailure, mailboxNeedsAPerson, pilotFailure } from "../../src/server/live-pilot/failure";

const gmail = (status: number, reason?: string) =>
  Object.assign(new Error("Gmail provider response rejected"), { status, reason });

describe("what a failure means for the mailbox", () => {
  it("treats a Gmail server error as brief trouble that costs no try", () => {
    for (const status of [500, 502, 503]) {
      expect(isTransientFailure(gmail(status))).toBe(true);
      expect(mailboxNeedsAPerson(gmail(status))).toBe(false);
    }
  });

  it("treats a 429, and a 403 that is a rate or quota limit, as brief trouble", () => {
    for (const error of [gmail(429), gmail(403, "rateLimitExceeded"), gmail(403, "userRateLimitExceeded"), gmail(403, "quotaExceeded")]) {
      expect(isTransientFailure(error)).toBe(true);
      expect(mailboxNeedsAPerson(error)).toBe(false);
    }
  });

  it("treats a refused credential, 401 or 403, as a mailbox that needs a person", () => {
    for (const error of [gmail(401), gmail(403), gmail(403, "forbidden")]) {
      expect(mailboxNeedsAPerson(error)).toBe(true);
      expect(isTransientFailure(error)).toBe(true);
      expect(pilotFailure(error)).toBe("Pier could not reach the mailbox.");
    }
  });

  it("leaves a refusal that is the message's own to the message", () => {
    for (const error of [gmail(400), gmail(404), new Error("Gmail provider response rejected"), new Error("Gmail test message unavailable")]) {
      expect(isTransientFailure(error)).toBe(false);
      expect(mailboxNeedsAPerson(error)).toBe(false);
    }
  });

  it("recognises a busy mailbox by its name as well as its class", () => {
    expect(isMailboxBusy(new MailboxBusyError())).toBe(true);
    expect(isMailboxBusy(Object.assign(new Error("x"), { name: "MailboxBusyError" }))).toBe(true);
    expect(isMailboxBusy(new Error("Gmail mailbox operation in progress"))).toBe(false);
  });
});
