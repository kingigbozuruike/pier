import { describe, expect, it } from "vitest";
import { assessProcurementOptions, type OptionAssessmentInput } from "../../src/server/gc-intake/option-assessment";
import { deriveProcurementForecast } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";

const source = { artifactId: "artifact", providerSourceId: "trade-reply", location: "Line 3" };
const known = <T>(value: T) => ({ state: "known" as const, value, source });
const unknown = { state: "unknown" as const, reason: "Not evidenced" };
const scenario: OptionAssessmentInput["scenario"] = {
  unit: "project_week", origin: "Project start", startWeek: 16, requiredWeek: 48, leadTimeBasis: "release",
  dependency: { kind: "sequential", rationale: "Release after gate" }, rationale: "Planning assumption",
};
function option(id: string, weeks: number) {
  const assume = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fixture" });
  const current: ReplyPackageFacts = { code: "steel", leadWeeks: { state: "found", value: weeks, source },
    basis: { state: "found", value: "release", source }, certainty: { state: "found", value: "estimate", source },
    exclusions: { state: "missing", source } };
  const result = deriveProcurementForecast({ baseline: { timeBasis: { unit: "project_week", origin: "Project start" },
    startWeek: assume(16), requiredWeek: assume(48), originalLeadWeeks: assume(34),
    dependency: { kind: "sequential", rationale: "Release after gate" }, leadTimeBasis: "release" }, current });
  return { id, name: id, compliance: known(true), capacity: known(true), specification: known(true),
    approval: known(true), lead: known({ weeks, basis: "release", classification: "estimate" as const }),
    cost: known({ minorUnits: 10000, currency: "USD" }), forecast: {
      week: result.forecast!.week, status: result.forecast!.status, scope: result.scope, ruleVersion: result.ruleVersion,
    } };
}

describe("evidence-linked option assessment", () => {
  it("does not promote a faster alternate missing compliance or capacity", () => {
    const alternate = { ...option("alternate", 20), compliance: unknown, capacity: unknown,
      cost: known({ minorUnits: 12000, currency: "USD" }) };
    const result = assessProcurementOptions({ scenario, referenceOptionId: "current", options: [option("current", 40), alternate] });
    expect(result).toMatchObject({ selection: null, commitment: false, assessments: [
      { id: "current", viability: "conditionally_viable", forecast: { week: 56, varianceToNeedWeeks: 8 } },
      { id: "alternate", viability: "unknown", mostConsequentialGap: { field: "compliance", reason: "Not evidenced" },
        forecast: { week: 36 }, tradeoffs: [{ kind: "schedule", difference: -20, sources: [source, source] },
          { kind: "cost", difference: 2000, sources: [source, source] }] },
    ] });
    expect(result.assessments[1]!.evidence.lead).toEqual(alternate.lead);
  });

  it("keeps failed requirements and unknown dependencies explicit", () => {
    const blocked = { ...option("blocked", 20), compliance: known(false), forecast: null };
    const result = assessProcurementOptions({ scenario: { ...scenario, dependency: { kind: "unknown", reason: "Gate not known" } },
      referenceOptionId: "blocked", options: [blocked] });
    expect(result.assessments[0]).toMatchObject({ viability: "blocked", blocks: [{ field: "compliance", source }],
      gaps: [{ field: "dependency", reason: "Gate not known" }], forecast: null });
  });

  it("rejects mismatched forecasts and distinguishes incomparable currencies", () => {
    const reference = option("current", 40);
    const alternate = { ...option("alternate", 20), cost: known({ minorUnits: 500, currency: "EUR" }) };
    const result = assessProcurementOptions({ scenario, referenceOptionId: "current", options: [reference, alternate] });
    expect(result.assessments[1]!.costComparison).toBe("incompatible_currency");
    expect(result.assessments[1]!.tradeoffs).toHaveLength(1);
    expect(() => assessProcurementOptions({ scenario, referenceOptionId: "current",
      options: [{ ...reference, forecast: { ...reference.forecast, week: 1 } }] })).toThrow(/does not match/);
  });

  it("does not project a lead from a different trigger", () => {
    const basisSource = { ...source, location: "Line 4" };
    const alternate = { ...option("alternate", 20), lead: { ...known({ weeks: 20, basis: "order", classification: "estimate" as const }),
      basisSource }, forecast: null };
    const result = assessProcurementOptions({ scenario, referenceOptionId: "alternate", options: [alternate] });
    expect(result.assessments[0]).toMatchObject({ forecast: null, viability: "unknown",
      mostConsequentialGap: { field: "lead", reason: "Lead-time basis does not match the scenario", source: basisSource } });
  });

  it("accepts baseline scenario text through 1000 characters without widening option or source limits", () => {
    const long = "x".repeat(1000);
    const input = { scenario: { ...scenario, origin: long, rationale: long,
      dependency: { kind: "sequential" as const, rationale: long } }, referenceOptionId: "current", options: [option("current", 40)] };
    expect(assessProcurementOptions(input).scenario).toMatchObject({ origin: long, rationale: long,
      dependency: { rationale: long } });
    expect(() => assessProcurementOptions({ ...input, scenario: { ...input.scenario, origin: long + "x" } })).toThrow();
    expect(() => assessProcurementOptions({ ...input, options: [{ ...option("current", 40), name: "x".repeat(501) }] })).toThrow();
    expect(() => assessProcurementOptions({ ...input, options: [{ ...option("current", 40),
      compliance: { state: "known", value: true, source: { ...source, location: "x".repeat(501) } } }] })).toThrow();
  });
});
