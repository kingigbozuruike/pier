import { describe, expect, it } from "vitest";
import type { ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import { releaseReadiness, releaseReadinessLine, type ReleaseReadinessInput } from "../../src/server/gc-intake/release-readiness";
import { replyClock } from "../../src/server/gc-intake/reply-clock";

const assumed = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fictional owner assumption" });
const baseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(10), requiredWeek: assumed(48), originalLeadWeeks: assumed(34),
  dependency: { kind: "sequential", rationale: "Released after the approved design" },
  leadTimeBasis: "from release of approved shop drawings",
};
const clock = replyClock({ request: "inquiry", returnBy: "2026-12-20", now: new Date("2026-12-10T12:00:00Z"), sent: true });
const overdueClock = replyClock({ request: "inquiry", returnBy: "2026-12-20", now: new Date("2026-12-23T12:00:00Z"), sent: true });

const input = (overrides: Partial<ReleaseReadinessInput> = {}): ReleaseReadinessInput => ({
  baseline,
  revision: { forecast: { week: 44, weeksBeyondNeed: 0 }, unknowns: [], certainty: "estimate" },
  decision: { status: "approved", approvedAt: new Date("2026-12-11T00:00:00Z"), approvedByName: "Avery Chen" },
  followup: null,
  clock,
  ...overrides,
});

const status = (result: ReturnType<typeof releaseReadiness>, gate: string) =>
  result.gates.find((item) => item.gate === gate)!.status;

describe("the release-readiness record", () => {
  it("reads every gate from the recorded facts when they all hold", () => {
    const result = releaseReadiness(input());
    expect(result.state).toBe("ready");
    expect(result.gates.map((gate) => gate.status)).toEqual(["met", "in_hand", "met", "met", "met"]);
    expect(result.latestReleaseWeek).toBe(14);
    expect(result.plannedWeek).toBe(44);
    expect(result.requiredWeek).toBe(48);
    expect(result.ruleVersion).toBe("release-readiness-v1");
  });

  it("names each missing fact instead of guessing when nothing is recorded", () => {
    const result = releaseReadiness(input({ baseline: null, revision: null, decision: null }));
    expect(result.state).toBe("incomplete");
    expect(status(result, "release_basis")).toBe("unknown");
    expect(status(result, "release_milestone")).toBe("unknown");
    expect(status(result, "bid_status")).toBe("unknown");
    expect(status(result, "approval")).toBe("unknown");
    expect(status(result, "forecast_vs_need")).toBe("unknown");
    expect(result.gates.filter((gate) => gate.missing).map((gate) => gate.missing)).toEqual([
      "A baseline with the release trigger the lead time runs from",
      "An accepted, reviewed supplier statement",
      "An approved decision for the exact request in hand",
      "A baseline with its start, need-by and assumed lead",
      "An accepted forecast revision built from a reviewed reply",
    ]);
  });

  it("carries a late forecast as a named risk, not as ready", () => {
    const result = releaseReadiness(input({ revision: { forecast: { week: 56, weeksBeyondNeed: 8 }, unknowns: [],
      certainty: "estimate" } }));
    expect(result.state).toBe("at_risk");
    expect(status(result, "forecast_vs_need")).toBe("late");
    expect(result.gates.find((gate) => gate.gate === "forecast_vs_need")!.basis).toContain("8 weeks past need week 48");
    expect(releaseReadinessLine(result)).toContain("Past need");
  });

  it("keeps a statement that is not comparable at risk and says what is missing", () => {
    const result = releaseReadiness(input({ revision: { forecast: null,
      unknowns: ["Lead-time basis is missing or does not match the baseline trigger"], certainty: null } }));
    expect(status(result, "bid_status")).toBe("at_risk");
    expect(status(result, "forecast_vs_need")).toBe("unknown");
    expect(result.gates.find((gate) => gate.gate === "forecast_vs_need")!.missing)
      .toBe("Lead-time basis is missing or does not match the baseline trigger");
  });

  it("blocks a superseded approval and requires a renewed exact approval", () => {
    const result = releaseReadiness(input({ decision: { status: "stale", approvedAt: new Date("2026-12-11T00:00:00Z") } }));
    expect(result.state).toBe("blocked");
    expect(status(result, "approval")).toBe("blocked");
    expect(result.gates.find((gate) => gate.gate === "approval")!.basis).toContain("renewed exact approval");
  });

  it("keeps a hard block ahead of a risk and of a draft decision", () => {
    const result = releaseReadiness(input({
      decision: { status: "draft" },
      revision: { forecast: { week: 56, weeksBeyondNeed: 8 }, unknowns: [], certainty: "estimate" },
      assessment: { viability: "blocked", gaps: [], blocks: ["compliance"] },
    }));
    expect(result.state).toBe("blocked");
    expect(status(result, "bid_status")).toBe("blocked");
    expect(status(result, "approval")).toBe("at_risk");
  });

  it("puts an unanswered request on the bid gate with its overdue clock", () => {
    const result = releaseReadiness(input({ clock: overdueClock,
      followup: { state: "awaiting_reply", closureResolution: null },
      revision: { forecast: { week: 44, weeksBeyondNeed: 0 }, unknowns: [], certainty: "estimate" } }));
    expect(status(result, "bid_status")).toBe("at_risk");
    const basis = result.gates.find((gate) => gate.gate === "bid_status")!.basis;
    expect(basis).toContain("has not replied");
    expect(basis).toContain("overdue by 3 days");
  });

  it("keeps a clarification that closed unresolved as a risk", () => {
    const result = releaseReadiness(input({ followup: { state: "closed", closureResolution: "unresolved" } }));
    expect(status(result, "bid_status")).toBe("at_risk");
    expect(result.gates.find((gate) => gate.gate === "bid_status")!.basis).toContain("closed unresolved");
  });

  it("never reads a supplier statement in hand as a met gate", () => {
    const result = releaseReadiness(input());
    const bid = result.gates.find((gate) => gate.gate === "bid_status")!;
    expect(bid.status).toBe("in_hand");
    expect(bid.basis).toContain("still not a commitment");
    expect(releaseReadinessLine(result)).toContain("nothing here approves a release");
  });

  it("quotes the recorded lead-time trigger instead of splicing it into a sentence", () => {
    const basis = releaseReadiness(input()).gates.find((gate) => gate.gate === "release_basis")!.basis;
    expect(basis).toBe("Lead time runs “from release of approved shop drawings”; "
      + "the sequential relationship is recorded with its rationale.");
  });

  it("names a release week that no longer reaches the need", () => {
    const late: ProcurementBaseline = { ...baseline, startWeek: assumed(30), requiredWeek: assumed(48),
      originalLeadWeeks: assumed(40) };
    const result = releaseReadiness(input({ baseline: late }));
    expect(status(result, "release_milestone")).toBe("at_risk");
    expect(result.latestReleaseWeek).toBe(8);
    expect(result.gates.find((gate) => gate.gate === "release_milestone")!.basis).toContain("before the recorded start week 30");
  });

  it("leaves an unknown relationship undecided rather than assuming it is sequential", () => {
    const unknown: ProcurementBaseline = { ...baseline, dependency: { kind: "unknown", rationale: "Nobody recorded it" } };
    const result = releaseReadiness(input({ baseline: unknown }));
    expect(status(result, "release_basis")).toBe("unknown");
    expect(status(result, "release_milestone")).toBe("unknown");
    expect(result.plannedWeek).toBeNull();
    expect(result.state).toBe("incomplete");
  });

  it("shortens the latest release week by a recorded overlap", () => {
    const overlap: ProcurementBaseline = { ...baseline, dependency: { kind: "overlap", weeks: 4, rationale: "Fabrication overlaps" } };
    const result = releaseReadiness(input({ baseline: overlap }));
    expect(result.latestReleaseWeek).toBe(18);
    expect(result.plannedWeek).toBe(40);
  });

  it("is deterministic for the same input", () => {
    expect(releaseReadiness(input())).toEqual(releaseReadiness(input()));
  });

  it("prints one line a register can use, and nothing that sounds like an approval", () => {
    const ready = releaseReadinessLine(releaseReadiness(input()));
    expect(ready).toContain("nothing here approves a release");
    expect(releaseReadinessLine(null)).toContain("No release-readiness record");
  });
});
