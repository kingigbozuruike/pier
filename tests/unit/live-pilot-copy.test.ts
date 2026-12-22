import { expect, it, vi } from "vitest";
import { pilotCopy, formatCalendarDate } from "../../src/server/live-pilot/copy";
import { pilotOriginRefusal, pilotSignInRefusal } from "../../src/server/auth/pilot-signin";
import { pilotFailure } from "../../src/server/live-pilot/failure";
import { pilotRegisterHeader, pilotRegisterRows, pilotRowStatus } from "../../src/server/live-pilot/register-csv";
import type { PilotOffer, PilotWork } from "../../src/server/live-pilot/register";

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
  // can print is swept for each state a firm can be in and held to the same list as the screen.
  const offer = (over: Partial<PilotOffer>): PilotOffer => ({ inquiryId: "i", company: "Kestrel Iron Works LLC", leadWeeks: 36,
    week: 52, exposureWeeks: 4, scheduleState: "forecast", scheduleNote: pilotCopy.work.late(52, 4, 48), question: null,
    previousWeeks: null, basis: null, certainty: "estimate", price: null, exclusions: null, laterExclusions: null,
    condition: null, declined: null, gaps: [], ...over });
  const states: Partial<PilotOffer>[] = [{}, { condition: "Only holds if the mill order is placed" }, { week: 48, exposureWeeks: 0,
    scheduleNote: pilotCopy.work.onTime(48) }, { week: null, exposureWeeks: null, scheduleState: "dependency",
    scheduleNote: pilotCopy.work.waitingOn("Cooling") }, { week: null, exposureWeeks: null, leadWeeks: null,
    scheduleNote: pilotCopy.work.waitingLead }, { leadWeeks: null, week: null, exposureWeeks: null, declined: { reason: "Supplier will not quote" },
    scheduleNote: pilotCopy.work.declinedNote("Kestrel Iron Works LLC") }, { question: "asked" }, { question: "prepared" }];
  const cells = new Set<string>([pilotRegisterHeader.join(", ")]);
  for (const status of ["sent", "answered", "unclear"] as const) {
    for (const state of states) {
      const work = { inquiries: [{ id: "i", packageCode: "steel", label: "Structural steel", company: "Kestrel Iron Works LLC",
        status, returnBy: "2026-12-29", answeredOn: new Date("2026-12-22T05:00:00Z") }],
      answers: status === "answered" ? [{ offers: [offer(state)] }] : [], schedule: [{ packageCode: "steel", needByWeek: 48 }] } as unknown as PilotWork;
      for (const row of pilotRegisterRows(work)) for (const cell of row) cells.add(String(cell));
    }
  }
  for (const status of Object.values(pilotRowStatus)) cells.add(status);
  expect(cells.size).toBeGreaterThan(15);
  for (const wanted of ["Declined", "Late", "On time", "Waiting on another package", "No lead time given",
    "Nothing to chase: the firm declined", "Decide what to ask next", "Ask Kestrel Iron Works LLC to confirm the condition in writing"]) {
    expect([...cells], `the sweep never reached "${wanted}"`).toContain(wanted);
  }
  for (const text of cells) {
    const lower = text.toLowerCase();
    for (const word of banned) expect(lower, `the download says "${word}" in "${text}"`).not.toContain(word);
    expect(text, `an identifier in "${text}"`).not.toMatch(/\b[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(text).not.toMatch(/[a-z]_[a-z]|_id\b|sha256|revision_id|approval|baseline|not yet interpreted/i);
  }
});
