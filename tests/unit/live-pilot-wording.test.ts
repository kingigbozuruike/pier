import { describe, expect, it } from "vitest";
import { followupBodyText } from "../../src/server/gc-intake/gmail-live-followup";
import { clipSentences, plainCondition } from "../../src/server/gc-intake/sentences";
import { pilotCopy } from "../../src/server/live-pilot/copy";
import { answersFor } from "../../src/server/live-pilot/register";
import { pilotRegisterRows } from "../../src/server/live-pilot/register-csv";
import { buildQuestion, type InquiryRow, type PilotFact } from "../../src/server/live-pilot/work";

describe("a condition reads the way a general contractor would say it", () => {
  it("drops the design team's gap codes and the dots of a cut-off sentence", () => {
    const coldwater = "Only holds if the utility fault current letter (gap EN-06) is received before release and the rating does not change after...";
    const plain = plainCondition(coldwater);
    expect(plain).not.toMatch(/gap|EN-06|\.\.\.|\u2026/);
    expect(plain).toBe("Only holds if the utility fault current letter is received before release and the rating does not change");
  });

  it("ends a cut-off text where its last whole sentence ends", () => {
    expect(plainCondition("The position holds for fifty days. After that it is re-quoted and the clock re...")).toBe("The position holds for fifty days");
  });

  it("leaves a plain condition as it was written", () => {
    expect(plainCondition("Price is conditional on mill confirmation.")).toBe("Price is conditional on mill confirmation");
  });

  it("shortens commentary to whole sentences and ends it with a full stop", () => {
    const text = "Rolling position holds for fifty business days from mill order date; if column sizes change after that, position is re-quoted and clock restarts and nothing else is promised beyond that.";
    const short = clipSentences(text, 120);
    expect(short.length).toBeLessThanOrEqual(120);
    expect(short).not.toMatch(/\.\.\.$/);
    expect(short).toMatch(/\.$/);
  });
});

const fact = (field: string, value: string | number, extra: Partial<PilotFact> = {}): PilotFact =>
  ({ field, state: "provisional", evidence: [{ value }], ...extra });

function inquiry(facts: PilotFact[], id = "one", company = "Vireo Glazing Systems"): InquiryRow {
  return {
    id, project_id: "p", package_code: "glazing", contact_id: id, status: "provider_accepted", attempt_id: null,
    envelope: { to: `${id}@trade.test`, from: "pier@x.test", subject: "s", bodyText: "Hello Anita,\r\n\r\nWe are the general contractor.",
      counterparty: { id, trade: "glazing", company, address: `${id}@trade.test` } },
    envelope_sha256: "", approved_at: new Date("2026-12-15T15:00:00Z"), provider_thread_id: "t", rfc_message_id: "<m>",
    register: { messageId: "m", correlatedTo: "<m>", proposal: { facts } }, register_sha256: "x", register_reviewed_by: "u",
    register_reviewed_at: new Date(), forecast_baseline: null, forecast_revisions: [], baseline_version: 1,
    created_at: new Date(), expires_at: new Date(),
  } as InquiryRow;
}

describe("what the comparison line says", () => {
  const declined = [{ field: "certainty", state: "uncertain", evidence: [],
    qualification: "Supplier will not commit to a lead time until mock-up requirement and test standard are named" }] as PilotFact[];

  it("says nobody has answered only when nobody has", () => {
    expect(answersFor("glazing", "Glazing", [], new Map()).comparisonNote).toBe(pilotCopy.work.comparison.none);
  });

  it("says a firm declined, with the reason it gave, and does not list what it left out", () => {
    const answers = answersFor("glazing", "Glazing", [inquiry(declined)], new Map());
    expect(answers.comparison).toBe("declined");
    expect(answers.comparisonNote).toBe("The firm declined to quote this package.");
    expect(answers.offers[0]).toMatchObject({ declined: { reason: expect.stringContaining("mock-up requirement") }, gaps: [] });
  });

  it("says no price was given when a firm answered with a lead time and no price", () => {
    const answers = answersFor("glazing", "Glazing", [inquiry([fact("lead_weeks", 30)])], new Map());
    expect(answers.comparison).toBe("unpriced");
    expect(answers.comparisonNote).toMatch(/No price was given/);
    expect(answers.comparisonNote).not.toMatch(/Nobody has answered/);
  });

  it("says every firm declined when each of two did", () => {
    const answers = answersFor("glazing", "Glazing", [inquiry(declined, "one"), inquiry(declined, "two", "Second Glazing")], new Map());
    expect(answers.comparisonNote).toBe("Every firm asked declined to quote this package.");
  });
});

describe("the follow-up question reads as a general contractor's email", () => {
  const tip = (lead: number, certainty: string, week: number, beyond: number) => ({
    id: "r", priorRevisionId: null, registerSha256: "x", acceptedAt: "2026-12-16T00:00:00Z",
    evidence: { leadWeeks: { state: "found", value: lead }, basis: { state: "found", value: "from release of approved shop drawings and mill order placement" },
      certainty: { state: "found", value: certainty } },
    result: { forecast: { week, weeksBeyondNeed: beyond, exposure: "late" }, unknowns: [], changeFromPreviousWeeks: null, baselineWeek: null },
  }) as unknown as InquiryRow["forecast_revisions"][number];
  const steel = (): InquiryRow => {
    const row = inquiry([], "kestrel", "Kestrel Iron Works LLC");
    row.package_code = "steel";
    row.envelope.bodyText = "Hello Dale,\r\n\r\nWe are the general contractor.";
    row.envelope.package = { code: "steel", scope: "Structural steel framing and steel deck, SUM-104", needByWeek: 48 };
    return row;
  };

  it("greets the contact by first name, states the week plainly and quotes the trade's condition whole", () => {
    const claim: PilotFact = { field: "supplier_schedule_assertion", state: "provisional",
      evidence: [{ value: "Alternate mill can hold a 36-week rolling position if mill order is placed within 10 business days; mill confirmation makes it real" }] };
    const question = buildQuestion(steel(), tip(40, "estimate", 56, 8), [claim])!;
    const email = followupBodyText(question.bodyText, "2026-12-29", ["Morgan Ellis", "Breakwater Construction Group"]);
    expect(email).toBe([
      "Hello Dale,",
      "",
      "Thank you for your last message. On what you have told us, the structural steel framing and steel deck would arrive in project week 56, and we need it in project week 48, so it would be 8 weeks later than we need it.",
      "",
      "You said: Alternate mill can hold a 36-week rolling position if mill order is placed within 10 business days.",
      "",
      "Can you confirm that in writing, and tell us what you need from us before it holds?",
      "",
      "You gave 40 weeks, counted from release of approved shop drawings and mill order placement, as an estimate. What would turn that into a commitment, and what would make you withdraw it?",
      "",
      "Please reply by 29 December 2026, or say if you cannot respond by then.",
      "",
      "Thank you,",
      "Morgan Ellis",
      "Breakwater Construction Group",
    ].join("\r\n"));
    expect(email).not.toMatch(/The record has|recorded as|You told us that|\.\.\./);
  });

  it("asks only whether anything changed when there is nothing stated to confirm and the figure is a commitment", () => {
    const question = buildQuestion(steel(), tip(34, "commitment", 50, 2), [])!;
    expect(question.bodyText).toContain("Has anything changed since your last message that would move this date?");
    expect(question.bodyText).not.toMatch(/commitment, and what would make you withdraw/);
  });

  it("is signed only when there is a sender to sign it, and always says the date in words", () => {
    expect(followupBodyText("Hello Dale,", "2027-01-04")).toBe("Hello Dale,\r\n\r\nPlease reply by 4 January 2027, or say if you cannot respond by then.");
  });
});

describe("the register download's status is the schedule's own state", () => {
  const offer = (over: Record<string, unknown>) => ({ inquiryId: "i", company: "Loomis Electric and Switchgear", leadWeeks: 30, week: null,
    exposureWeeks: null, scheduleState: "waiting", scheduleNote: "", question: null, certainty: "estimate", condition: null, declined: null, ...over });
  const rowFor = (given: Record<string, unknown>) => {
    const work = { inquiries: [{ id: "i", packageCode: "switchgear", label: "Electrical switchgear", company: "Loomis Electric and Switchgear",
      status: "answered", returnBy: "2026-12-29", answeredOn: new Date("2026-12-22T05:00:00Z") }],
    answers: [{ offers: [offer(given)] }], schedule: [{ packageCode: "switchgear", needByWeek: 56 }] };
    return pilotRegisterRows(work as never)[0]!;
  };

  it("says waiting on another package only when the schedule says it waits on one", () => {
    const waiting = rowFor({ scheduleState: "dependency", scheduleNote: pilotCopy.work.waitingOn("Cooling") });
    expect(waiting[2]).toBe("Waiting on another package");
    expect(waiting[6]).toMatch(/starts this after Cooling/);
  });

  it("does not call a lead time with no place on the schedule a wait on another package", () => {
    const unplaced = rowFor({ scheduleState: "waiting", scheduleNote: pilotCopy.work.noWeekYet });
    expect(unplaced[2]).toBe("No week yet");
    expect(unplaced[4]).toBe(30);
    expect(unplaced[6]).toBe(pilotCopy.work.noWeekYet);
    expect(unplaced[11]).not.toMatch(/another package/);
  });

  it("says no lead time was given when none was", () => {
    const none = rowFor({ leadWeeks: null, scheduleState: "waiting", scheduleNote: pilotCopy.work.waitingLead });
    expect(none[2]).toBe("No lead time given");
  });
});
