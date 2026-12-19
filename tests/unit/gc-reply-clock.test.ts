import { expect, it } from "vitest";
import { replyClock, returnByDate } from "../../src/server/gc-intake/reply-clock";
import { needsAttention, nextAction } from "../../src/server/gc-intake/workspace-summary";

it("derives one deterministic return-by date five working days after the request was received", () => {
  expect(returnByDate(new Date("2026-12-19T16:40:00Z"))).toBe("2026-12-25");
  expect(returnByDate(new Date("2026-12-24T08:00:00Z"))).toBe("2026-12-31");
  expect(returnByDate(new Date("2026-12-23T23:59:59Z"))).toBe("2026-12-30");
  expect(returnByDate("2027-01-08T15:00:00Z")).toBe("2027-01-15");
  expect(returnByDate("2026-12-19T16:40:00Z")).toBe(returnByDate("2026-12-19T16:40:00Z"));
});

it("states awaiting, overdue and received against the same return-by date", () => {
  const returnBy = "2026-12-25";
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2026-12-21T09:00:00Z") })).toEqual({
    returnBy, state: "awaiting", daysBeforeReturnBy: 4, replyReceivedAt: null, request: "inquiry",
    text: "Initial inquiry: awaiting reply · return by 2026-12-25 (in 4 days)",
  });
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2026-12-25T23:00:00Z") })).toMatchObject({
    state: "awaiting", daysBeforeReturnBy: 0, text: "Initial inquiry: awaiting reply · return by 2026-12-25 (today)",
  });
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2026-12-28T00:30:00Z") })).toMatchObject({
    state: "overdue", daysBeforeReturnBy: -3, text: "Initial inquiry: overdue by 3 days",
  });
  expect(replyClock({ request: "followup", returnBy, now: new Date("2026-12-26T10:00:00Z") })).toMatchObject({
    state: "overdue", daysBeforeReturnBy: -1, text: "Follow-up: overdue by 1 day",
  });
  expect(replyClock({ returnBy, now: new Date("2026-12-28T00:30:00Z") })).toMatchObject({
    state: "overdue", text: "overdue by 3 days",
  });
});

it("reports when a reply landed relative to the return-by date and never invents one", () => {
  const returnBy = "2026-12-25";
  const replyAt = new Date("2026-12-23T10:00:00Z");
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2027-01-10T00:00:00Z"), replyReceivedAt: replyAt }))
    .toEqual({ returnBy, state: "received", daysBeforeReturnBy: 2, replyReceivedAt: replyAt, request: "inquiry",
      text: "Initial inquiry: reply received 2 days before the return-by date" });
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2027-01-10T00:00:00Z"), replyReceivedAt: new Date("2026-12-25T18:00:00Z") }))
    .toMatchObject({ state: "received", text: "Initial inquiry: reply received on the return-by date" });
  expect(replyClock({ request: "inquiry", returnBy, now: new Date("2027-01-10T00:00:00Z"), replyReceivedAt: new Date("2026-12-30T11:00:00Z") }))
    .toMatchObject({ state: "received", daysBeforeReturnBy: -5,
      text: "Initial inquiry: reply received late · 5 days after the return-by date" });
  expect(replyClock({ returnBy, now: new Date("2026-12-21T00:00:00Z"), replyReceivedAt: new Date("2026-12-19T00:00:00Z") }))
    .toMatchObject({ state: "received", daysBeforeReturnBy: 6, text: "reply received 6 days before the return-by date" });
  for (const returnBy of [null, undefined, "", "not-a-date"]) {
    expect(replyClock({ request: "inquiry", sent: false, returnBy, now: new Date("2026-12-21T00:00:00Z") }))
      .toEqual({ returnBy: null, state: "nothing_sent", daysBeforeReturnBy: null, replyReceivedAt: null, request: "inquiry",
        text: "No return-by date: nothing sent" });
    expect(replyClock({ returnBy, now: new Date("2026-12-21T00:00:00Z") }))
      .toEqual({ returnBy: null, state: "not_requested", daysBeforeReturnBy: null, replyReceivedAt: null, request: null,
        text: "No return-by date recorded" });
  }
});

it("makes the next action line carry the clock for open work and leave settled work alone", () => {
  const awaiting = replyClock({ request: "inquiry", returnBy: "2026-12-25", now: new Date("2026-12-21T09:00:00Z") });
  const overdue = replyClock({ request: "inquiry", returnBy: "2026-12-25", now: new Date("2026-12-29T09:00:00Z") });
  const received = replyClock({ request: "inquiry", returnBy: "2026-12-25", now: new Date("2026-12-29T09:00:00Z"),
    replyReceivedAt: new Date("2026-12-22T09:00:00Z") });
  const base = { status: "exposed" as const, decision: "approved" as const, followup: "awaiting_reply" as const };
  expect(nextAction({ ...base, clock: awaiting }))
    .toBe("Await the counterpart reply — Initial inquiry: awaiting reply · return by 2026-12-25 (in 4 days)");
  expect(nextAction({ ...base, clock: overdue })).toBe("Chase the counterpart reply — Initial inquiry: overdue by 4 days");
  expect(nextAction({ ...base, clock: null })).toBe("Await the counterpart reply");
  expect(nextAction({ ...base, followup: "closed", weeksBeyondNeed: 8, clock: received }))
    .toBe("Objective resolved; still 8 weeks past need");
  expect(nextAction({ ...base, followup: "closed", closureResolution: "unresolved", clock: overdue }))
    .toBe("Closed unresolved; objective still open — Initial inquiry: overdue by 4 days");
  expect(nextAction({ status: "not_interpreted", decision: null, followup: null, clock: awaiting })).toBe("View source");
  expect(nextAction({ status: "expired", decision: null, followup: null, clock: overdue })).toBe("Source evidence expired");
  expect(nextAction({ status: "unknown", decision: null, followup: null, clock: overdue }))
    .toBe("Provide the missing dependency fact — Initial inquiry: overdue by 4 days");
  expect(nextAction({ status: "unknown", decision: null, followup: null, clock: awaiting }))
    .toBe("Provide the missing dependency fact");
  expect(nextAction({ status: "exposed", decision: "stale", followup: null, clock: overdue }))
    .toBe("Re-draft the decision against current evidence — Initial inquiry: overdue by 4 days");
  expect(nextAction({ status: "exposed", decision: "draft", followup: null, clock: received }))
    .toBe("Approve or revise the decision");
});

it("raises attention for an overdue request without changing the other triggers", () => {
  const overdue = replyClock({ request: "inquiry", returnBy: "2026-12-25", now: new Date("2026-12-29T09:00:00Z") });
  const awaiting = replyClock({ request: "inquiry", returnBy: "2026-12-25", now: new Date("2026-12-21T09:00:00Z") });
  expect(needsAttention({ status: "on_time", decision: "approved", followup: "awaiting_reply", clock: overdue })).toBe(true);
  expect(needsAttention({ status: "on_time", decision: "approved", followup: "awaiting_reply", clock: awaiting })).toBe(false);
  expect(needsAttention({ status: "on_time", decision: "approved", followup: "awaiting_reply" })).toBe(false);
});
