import { describe, expect, it } from "vitest";
import { isMailboxBusy, MailboxBusyError } from "../../src/server/gc-intake/mailbox-busy";
import { isTransientFailure, mailboxNeedsAPerson, pilotFailure } from "../../src/server/live-pilot/failure";

const gmail = (status: number) => Object.assign(new Error("Gmail provider response rejected"), { status });

describe("what a failure means for the mailbox", () => {
  it("treats a Gmail server error as brief trouble that costs no try", () => {
    for (const status of [500, 502, 503]) {
      expect(isTransientFailure(gmail(status))).toBe(true);
      expect(mailboxNeedsAPerson(gmail(status))).toBe(false);
    }
  });

  it("treats a 429 and a 403, which is how Gmail sends its rate and quota limits, as brief trouble", () => {
    for (const status of [429, 403]) {
      expect(isTransientFailure(gmail(status))).toBe(true);
      expect(mailboxNeedsAPerson(gmail(status))).toBe(false);
      expect(pilotFailure(gmail(status))).toBe("Pier could not reach the mailbox.");
    }
  });

  it("treats a 401 as a mailbox that needs a person, and costs no try", () => {
    expect(mailboxNeedsAPerson(gmail(401))).toBe(true);
    expect(isTransientFailure(gmail(401))).toBe(true);
    expect(pilotFailure(gmail(401))).toBe("Pier could not reach the mailbox.");
  });

  it("leaves a refusal that is the message's own to the message", () => {
    for (const error of [gmail(400), gmail(404), new Error("Gmail provider response rejected"), new Error("Gmail test message unavailable")]) {
      expect(isTransientFailure(error)).toBe(false);
      expect(mailboxNeedsAPerson(error)).toBe(false);
    }
  });

  it("does not read another provider's status as the mailbox's", () => {
    const model = Object.assign(new Error("Anthropic request refused"), { status: 401 });
    expect(mailboxNeedsAPerson(model)).toBe(false);
    expect(isTransientFailure(model)).toBe(false);
    expect(pilotFailure(model)).not.toBe("Pier could not reach the mailbox.");
  });

  it("recognises a busy mailbox by its name as well as its class", () => {
    expect(isMailboxBusy(new MailboxBusyError())).toBe(true);
    expect(isMailboxBusy(Object.assign(new Error("x"), { name: "MailboxBusyError" }))).toBe(true);
    expect(isMailboxBusy(new Error("Gmail mailbox operation in progress"))).toBe(false);
  });
});
