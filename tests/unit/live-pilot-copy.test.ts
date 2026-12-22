import { expect, it, vi } from "vitest";
import { pilotCopy, formatCalendarDate } from "../../src/server/live-pilot/copy";
import { pilotOriginRefusal, pilotSignInRefusal } from "../../src/server/auth/pilot-signin";
import { pilotFailure } from "../../src/server/live-pilot/failure";
import { pilotRegisterHeader, pilotStatusText, plainDecisionText, plainNextAction }
  from "../../src/server/live-pilot/register-csv";

/**
 * The spec's copy test: every visible word has to make sense to someone in construction, and none of
 * it may name a model, a model price, or the pilot's own machinery. This checks the copy module; the
 * browser suite checks the same list against the rendered screens, where the values a document or a
 * message supplied are visible too.
 */
const banned = ["anthropic", "claude", "sonnet", "haiku", "gpt", "llm", "ledger", "digest", "sha256",
  "interpretation", "attest", "retention", "pilot operator", "fictional", "synthetic", "simulated",
  "demo", "local", "recorded in", "decided by pilot", "just use this text"];

/**
 * Every sentence the copy module can produce. A function is called with the shapes the screen calls it
 * with — a count and a date, and a list where a line names several things — so the words a list or a
 * week produces are checked too, not only the words a bare string carries.
 */
const argumentShapes = [[2, "2027-01-04"], [["a document", "another document"], "Kestrel Iron Works LLC"]];
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return argumentShapes.flatMap((args) => {
    try {
      return [String((value as (...rest: unknown[]) => unknown)(...args))];
    } catch {
      return [];
    }
  });
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

it("says nothing on the pilot screen that a person in construction would not use", () => {
  // Refusals are logged with their reason; the sentence a person sees is what this checks.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const text of [...strings(pilotCopy), pilotFailure(new Error("anything")),
    formatCalendarDate("2027-11-29"), pilotSignInRefusal, pilotOriginRefusal]) {
    const lower = text.toLowerCase();
    for (const word of banned) expect(lower, `“${text}” says “${word}”`).not.toContain(word);
  }
});

it("names the three things a person needs on a notice and nothing else", () => {
  expect(pilotCopy.title).toBe("Live Pilot");
  expect(pilotCopy.watching).toBe("Pier is watching the inbox.");
  expect(pilotCopy.approve).toBe("Approve");
  expect(pilotCopy.reject).toBe("Not a project");
  expect(pilotCopy.documents(1)).toBe("1 document");
  expect(pilotCopy.documents(3)).toBe("3 documents");
  expect(pilotCopy.held("x@example.invalid")).toContain("could not confirm who sent it");
});

it("asks for one code on the sign-in screen and says nothing else", () => {
  // A person types a code from a file they were handed. Anything beyond that is machinery they would
  // have to be taught, so the screen is a title, the field, the button and one line about the code.
  expect(pilotCopy.signIn).toMatchObject({ title: "Live Pilot", label: "Pairing code", submit: "Sign in" });
  expect(pilotCopy.signIn.hint.split(" ").length).toBeLessThanOrEqual(10);
  expect(pilotSignInRefusal).toBe("That code did not work. Check it and try again.");
  for (const text of Object.values(pilotCopy.signIn)) {
    expect(text).not.toMatch(/127\.0\.0\.1|localhost|loopback|operator|owner|workspace/i);
  }
});

it("writes a date the way a job sheet does", () => {
  expect(formatCalendarDate("2027-11-29")).toBe("29 November 2027");
  expect(formatCalendarDate("2028-01-10")).toBe("10 January 2028");
});

it("states an answer's lead time once and counts it from the trade's own words", () => {
  // The week belongs to the schedule, which states it against the need date; an answer that repeated
  // it went stale the moment the trade revised the lead time.
  expect(pilotCopy.work.offer("Kestrel Iron Works LLC", 34, null)).toBe("Kestrel Iron Works LLC quoted 34 weeks.");
  expect(pilotCopy.work.offer("Kestrel Iron Works LLC", null, null)).toBe("Kestrel Iron Works LLC gave no lead time.");
  // An answer that moved says where it moved from, so the screen and the register cannot read as two figures.
  expect(pilotCopy.work.offer("Kestrel Iron Works LLC", 40, 34))
    .toBe("Kestrel Iron Works LLC quoted 40 weeks, up from 34.");
  expect(pilotCopy.work.offer("Kestrel Iron Works LLC", 32, 40))
    .toBe("Kestrel Iron Works LLC quoted 32 weeks, down from 40.");
  expect(pilotCopy.work.basis("from release of approved shop drawings"))
    .toBe("Counted from release of approved shop drawings");
  expect(pilotCopy.work.basis("contract execution")).toBe("Counted from contract execution");
  expect(pilotCopy.work.basis(null)).toBe("");
  expect(pilotCopy.work.itemAnswered(new Date("2026-12-21T12:00:00Z"))).toBe("Answered 21 December 2026");
  expect(pilotCopy.work.itemAnswered(null)).toBe("Answered");
});

it("writes every cell the pilot register download can carry in a person's words", () => {
  // The download is read in a spreadsheet, away from the screen that explains any of it, so every value it
  // can print is held to the same list: statuses, decisions, next actions for each state of the work, and
  // both ends of the readiness line.
  const statuses = ["exposed", "unknown", "conditional", "on_time", "not_interpreted", "expired"] as const;
  const decisions = [null, "draft", "approved", "stale"] as const;
  const followups = [null, "not_sent", "awaiting_reply", "reply_matched_forecast_unreviewed", "ready_to_close",
    "open_send_failed_or_uncertain", "closed"] as const;
  const clocks = [null,
    { state: "awaiting", request: "return_by", text: "awaiting reply · return by 29 December 2026" },
    { state: "overdue", request: "return_by", text: "overdue by 3 days" },
    { state: "received", request: "return_by", text: "reply received on the return-by date" }] as const;
  const cells = new Set<string>([pilotRegisterHeader.join(", ")]);
  for (const status of statuses) {
    for (const decision of decisions) {
      for (const followup of followups) {
        for (const clock of clocks) {
          for (const closure of [null, "resolved", "unresolved"] as const) {
            for (const weeksBeyondNeed of [null, 0, 4]) {
              cells.add(plainNextAction({ status, decision, followup: followup ?? null,
                clock: clock as never, closure, weeksBeyondNeed }));
            }
          }
        }
      }
    }
  }
  // The status and decision columns are closed sets too, and the readiness line has a sentence per reason.
  for (const status of statuses) cells.add(pilotStatusText[status]);
  for (const status of ["draft", "approved", "stale"] as const) {
    cells.add(plainDecisionText({ status }));
  }
  cells.add(plainDecisionText(null));
  expect(cells.size).toBeGreaterThan(30);
  // Every branch a reader can meet is really in the sweep, not skipped by a shape that never matches.
  for (const wanted of ["Close it out against the reply on file", "Wait for the trade's answer",
    "Bring the reply into the schedule", "Decide what to ask next", "Send the approved question",
    "Settled, and still 4 weeks past the week it is needed", "Draft recorded, waiting on a person"]) {
    expect([...cells], `the sweep never reached "${wanted}"`).toContain(wanted);
  }
  for (const text of cells) {
    const lower = text.toLowerCase();
    for (const word of banned) expect(lower, `the download says "${word}" in "${text}"`).not.toContain(word);
    expect(text, `an identifier in "${text}"`).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(text).not.toMatch(/[a-z]_[a-z]|_id\b|sha256|revision_id/);
  }
  // The line the design review asked for: the file does not send a reader back to a screen to understand it.
  expect([...cells].some((text) => text.includes("Close with the matched evidence"))).toBe(false);
});
