import { describe, expect, it } from "vitest";
import { deriveProcurementForecast, type ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";

const source = { artifactId: "artifact", providerSourceId: "sheet", location: "Row 2" };
const assumption = (value: number) => ({ kind: "assumption" as const, value, rationale: "Demo planning assumption" });
const baseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Project start" },
  startWeek: assumption(16), requiredWeek: assumption(48), originalLeadWeeks: assumption(34),
  dependency: { kind: "sequential", rationale: "Lead starts after the gate" }, leadTimeBasis: "release",
};
const facts = (weeks: number): ReplyPackageFacts => ({
  code: "steel",
  leadWeeks: { state: "found", value: weeks, source },
  basis: { state: "found", value: "release", source },
  certainty: { state: "found", value: "estimate", source },
  exclusions: { state: "missing", source },
});

describe("package procurement forecast", () => {
  it("retains baseline and source through a revised estimate", () => {
    const first = deriveProcurementForecast({ baseline, current: facts(34) });
    const revised = deriveProcurementForecast({ baseline, current: facts(40), previous: facts(34) });
    expect(first).toMatchObject({ baselineWeek: 50, forecast: { week: 50, classification: "estimate", exposure: "late", weeksBeyondNeed: 2 } });
    expect(revised).toMatchObject({ baseline, baselineWeek: 50, forecast: { week: 56, classification: "estimate", weeksBeyondNeed: 8 },
      evidence: { leadWeeks: { value: 40, source } }, previous: { forecast: { week: 50 } }, changeFromPreviousWeeks: 6, scope: "package_dependency_only" });
    expect(baseline.originalLeadWeeks.value).toBe(34);
  });

  it("models explicit overlap and refuses to invent an unknown dependency", () => {
    expect(deriveProcurementForecast({ baseline: { ...baseline, dependency: { kind: "overlap", weeks: 4, rationale: "Assumed concurrent" } }, current: facts(34) }))
      .toMatchObject({ baselineWeek: 46, forecast: { week: 46, exposure: "on_or_before_need" } });
    expect(deriveProcurementForecast({ baseline: { ...baseline, dependency: { kind: "unknown", rationale: "Not established" } }, current: facts(34) }))
      .toMatchObject({ baselineWeek: null, forecast: null, unknowns: ["Dependency relationship is unknown"] });
  });

  it("keeps missing, conflicting, and mismatched evidence unknown", () => {
    const current = facts(40);
    current.leadWeeks = { state: "conflicting", alternatives: [{ value: 40, source }, { value: 42, source }] };
    current.basis = { state: "found", value: "order", source };
    expect(deriveProcurementForecast({ baseline, current })).toMatchObject({ forecast: null, evidence: current,
      unknowns: ["Current lead time is unavailable", "Lead-time basis is missing or does not match the baseline trigger"] });
  });

  it("detaches and freezes nested baseline and evidence snapshots", () => {
    const inputBaseline = structuredClone(baseline);
    const current = structuredClone(facts(40));
    const previous = structuredClone(facts(34));
    const result = deriveProcurementForecast({ baseline: inputBaseline, current, previous });
    inputBaseline.startWeek.value = 99;
    if (current.leadWeeks.state === "found") {
      current.leadWeeks.value = 1;
      current.leadWeeks.source.location = "changed";
    }
    if (previous.leadWeeks.state === "found") previous.leadWeeks.value = 2;
    expect(result).toMatchObject({ baseline: { startWeek: { value: 16 } }, forecast: { week: 56 },
      evidence: { leadWeeks: { value: 40, source: { location: "Row 2" } } },
      previous: { evidence: { leadWeeks: { value: 34 } }, forecast: { week: 50 } } });
    expect(Object.isFrozen(result.baseline.startWeek)).toBe(true);
    expect(Object.isFrozen(result.evidence.leadWeeks)).toBe(true);
    expect(Object.isFrozen(result.previous!.evidence.leadWeeks)).toBe(true);
  });

  it("rejects unsafe inputs and projections beyond the project-week horizon", () => {
    for (const value of [Number.MAX_SAFE_INTEGER, 10001, 1.5, -1, Infinity]) {
      expect(() => deriveProcurementForecast({ baseline: { ...baseline, startWeek: assumption(value) }, current: facts(34) })).toThrow();
      expect(() => deriveProcurementForecast({ baseline, current: facts(value) })).toThrow();
    }
    expect(() => deriveProcurementForecast({ baseline: { ...baseline, startWeek: assumption(9990) }, current: facts(34) })).toThrow();
    expect(() => deriveProcurementForecast({ baseline: { ...baseline, startWeek: assumption(9960) }, current: facts(50) })).toThrow();
  });
});
