import { assessProcurementOptions } from "./option-assessment";
import { sameLeadTimeBasis, type ProcurementBaseline } from "./procurement-forecast";
import type { SourcePointer } from "./proposal";
import type { ReplyPackageFacts } from "./reply-facts";

export interface GcAlternativeInput {
  id: string;
  label: string;
  evidence: ReplyPackageFacts;
}

const pointer = (source: SourcePointer) => ({
  artifactId: source.artifactId, providerSourceId: source.providerSourceId, location: source.location,
});
const notRecorded = (reason: string) => ({ state: "unknown" as const, reason });

/**
 * Compares only the supplier statements already accepted into forecast revisions.
 * Facts the reviewed replies do not carry stay unknown, so every recorded option is
 * reported as conditional and no option is selected, ranked as a commitment or priced.
 */
export function assessRecordedAlternatives(baseline: ProcurementBaseline, revisions: GcAlternativeInput[]) {
  const overlap = baseline.dependency.kind === "overlap" ? baseline.dependency.weeks : 0;
  const cited = revisions.flatMap((revision) => {
    const { leadWeeks: lead, basis, certainty } = revision.evidence;
    if (lead.state !== "found" || basis.state !== "found" || certainty.state !== "found") return [];
    if (lead.value < 1 || lead.value > 156) return [];
    const matchingBasis = sameLeadTimeBasis(basis.value, baseline.leadTimeBasis);
    const week = baseline.dependency.kind !== "unknown" && matchingBasis
      ? baseline.startWeek.value + lead.value - overlap : null;
    if (week !== null && (week < 0 || week > 10000)) return [];
    return [{
      id: revision.id,
      name: `${revision.label} · ${week === null ? "forecast unknown" : `project week ${week}`}`,
      compliance: notRecorded("Compliance is not recorded in the reviewed reply"),
      capacity: notRecorded("Capacity is not recorded in the reviewed reply"),
      specification: notRecorded("Specification coverage is not recorded in the reviewed reply"),
      approval: notRecorded("Approval status is not recorded in the reviewed reply"),
      lead: { state: "known" as const,
        value: { weeks: lead.value, basis: basis.value.trim(), classification: certainty.value },
        source: pointer(lead.source), basisSource: pointer(basis.source) },
      cost: notRecorded("No price is recorded in this evidence"),
      forecast: week === null ? null
        : { week, status: "conditional" as const, scope: "package_dependency_only" as const, ruleVersion: "package-week-v1" as const },
    }];
  });
  if (cited.length < 2) return null;
  return assessProcurementOptions({
    scenario: {
      unit: "project_week", origin: baseline.timeBasis.origin, startWeek: baseline.startWeek.value,
      requiredWeek: baseline.requiredWeek.value, leadTimeBasis: baseline.leadTimeBasis,
      dependency: baseline.dependency.kind === "unknown"
        ? { kind: "unknown" as const, reason: baseline.dependency.rationale }
        : baseline.dependency.kind === "overlap"
          ? { kind: "overlap" as const, weeks: baseline.dependency.weeks, rationale: baseline.dependency.rationale }
          : { kind: "sequential" as const, rationale: baseline.dependency.rationale },
      rationale: "Compares only the supplier statements recorded in accepted forecast revisions.",
    },
    referenceOptionId: cited.at(-1)!.id,
    options: cited,
  });
}
