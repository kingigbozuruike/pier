import { describe, expect, it } from "vitest";
import type { ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";
import { assessRecordedAlternatives } from "../../src/server/gc-intake/workspace-alternatives";

const assumed = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fictional plan" });
const source = { artifactId: "11111111-1111-4111-8111-111111111111", providerSourceId: "trade-sheet", location: "Row 2, lead_weeks" };
const found = <T>(value: T) => ({ state: "found" as const, value, source });

export const steelBaseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(16), requiredWeek: assumed(48), originalLeadWeeks: assumed(34),
  dependency: { kind: "sequential", rationale: "Assumes release after design" },
  leadTimeBasis: "After approved submittals",
};

function evidence(lead: number | null, basis = "After approved submittals"): ReplyPackageFacts {
  return {
    code: "steel",
    leadWeeks: lead === null ? { state: "missing", source } : found(lead),
    basis: found(basis), certainty: found("estimate" as const), exclusions: found("Installation excluded"),
  };
}

const revisions = (weeks: number[]) => weeks.map((lead, index) => ({
  id: `00000000-0000-4000-8000-00000000000${index + 1}`,
  label: index === weeks.length - 1 ? "Current supplier statement" : "Earlier supplier statement",
  evidence: evidence(lead),
}));

describe("recorded supplier alternatives", () => {
  it("compares two cited rejections of the same statement without selecting or pricing one", () => {
    const result = assessRecordedAlternatives(steelBaseline, revisions([34, 40]))!;
    expect(result.scope).toBe("assessment_only");
    expect(result.selection).toBeNull();
    expect(result.commitment).toBe(false);
    expect(result.referenceOptionId).toBe(revisions([34, 40]).at(-1)!.id);
    expect(result.assessments.map((option) => option.forecast?.week)).toEqual([50, 56]);
    expect(result.assessments[0]!.forecast?.varianceToNeedWeeks).toBe(2);
    expect(result.assessments[1]!.forecast?.varianceToNeedWeeks).toBe(8);
    expect(result.assessments[0]!.tradeoffs).toContainEqual(expect.objectContaining({ kind: "schedule", difference: -6, unit: "weeks" }));
    for (const option of result.assessments) {
      expect(option.viability).toBe("unknown");
      expect(option.gaps.map((gap) => gap.field)).toEqual(
        ["compliance", "capacity", "specification", "approval", "cost"]);
      expect(option.costComparison).toBe("unknown");
    }
    expect(result.assessments[1]!.mostConsequentialGap).toMatchObject({ field: "compliance" });
  });

  it("returns nothing when fewer than two complete statements exist", () => {
    expect(assessRecordedAlternatives(steelBaseline, [])).toBeNull();
    expect(assessRecordedAlternatives(steelBaseline, revisions([34]))).toBeNull();
    const incomplete = [{ ...revisions([34])[0]!, evidence: { ...evidence(34), basis: { state: "missing" as const, source } } }];
    expect(assessRecordedAlternatives(steelBaseline, incomplete)).toBeNull();
  });

  it("keeps an unknown dependency unknown instead of inventing a date", () => {
    const unknown: ProcurementBaseline = {
      ...steelBaseline, dependency: { kind: "unknown", rationale: "Roof sequence depends on an unresolved crane plan" },
    };
    const result = assessRecordedAlternatives(unknown, revisions([34, 40]))!;
    expect(result.assessments.map((option) => option.forecast)).toEqual([null, null]);
    expect(result.assessments[0]!.gaps.map((gap) => gap.field)).toContain("dependency");
  });

  it("does not compare a lead time whose basis differs from the pinned trigger", () => {
    const mismatched = revisions([34, 40]).map((revision) => ({
      ...revision, evidence: { ...revision.evidence, basis: found("After release") },
    }));
    const result = assessRecordedAlternatives(steelBaseline, mismatched)!;
    expect(result.assessments.map((option) => option.forecast)).toEqual([null, null]);
    expect(result.assessments[0]!.gaps).toContainEqual(expect.objectContaining({ field: "lead" }));
  });
});
