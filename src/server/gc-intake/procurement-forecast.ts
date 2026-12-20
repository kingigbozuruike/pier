import type { ReplyPackageFacts, ReplyFact } from "./reply-facts";
import type { SourcePointer } from "./proposal";

export type PlanningValue<T> =
  | { kind: "evidence"; value: T; source: SourcePointer }
  | { kind: "assumption"; value: T; rationale: string };

export interface ProcurementBaseline {
  timeBasis: { unit: "project_week"; origin: string };
  startWeek: PlanningValue<number>;
  requiredWeek: PlanningValue<number>;
  originalLeadWeeks: PlanningValue<number>;
  dependency:
    | { kind: "sequential"; rationale: string }
    | { kind: "overlap"; weeks: number; rationale: string }
    | { kind: "unknown"; rationale: string };
  leadTimeBasis: string;
}

export interface ProcurementForecastInput {
  baseline: ProcurementBaseline;
  current: ReplyPackageFacts;
  previous?: ReplyPackageFacts;
}

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

const MAX_PROJECT_WEEK = 10_000;

function validWeek(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PROJECT_WEEK;
}

function freezeSnapshot<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeSnapshot(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

function projectedWeek(start: number, lead: number, overlap: number) {
  const week = start + lead - overlap;
  if (!validWeek(week)) throw new Error("Projection exceeds the project-week horizon");
  return week;
}

function factValue<T>(fact: ReplyFact<T>): T | null {
  return fact.state === "found" ? fact.value : null;
}

/**
 * The leading clause of a stated lead-time trigger: lowercase, whitespace collapsed, everything before
 * the first comma, with trailing sentence punctuation dropped. A supplier re-quoting the same trigger
 * adds conditions after the comma ("…, not from award"), so the clause is what decides whether a
 * revised lead speaks to the baseline's trigger at all.
 */
export function leadingBasisClause(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ").split(",")[0]!.trim().replace(/[.;:]+$/, "").trim();
}

/**
 * Whether a reply's stated trigger is the baseline's trigger. A genuinely different trigger — a
 * different leading clause — is not comparable and leaves the forecast unknown; nothing is guessed
 * from similarity, word overlap or a shared vendor name.
 */
export function sameLeadTimeBasis(stated: string, baseline: string) {
  return leadingBasisClause(stated) === leadingBasisClause(baseline);
}

export function deriveProcurementForecast({ baseline, current, previous }: ProcurementForecastInput) {
  ({ baseline, current, previous } = structuredClone({ baseline, current, previous }));
  const { startWeek, requiredWeek, originalLeadWeeks, dependency } = baseline;
  if (![startWeek.value, requiredWeek.value, originalLeadWeeks.value].every(validWeek)
    || originalLeadWeeks.value === 0 || !baseline.leadTimeBasis.trim() || !baseline.timeBasis.origin.trim()
    || !dependency.rationale.trim() || (previous && previous.code !== current.code)
    || (dependency.kind === "overlap" && (!validWeek(dependency.weeks) || dependency.weeks > startWeek.value))) {
    throw new Error("Invalid procurement baseline");
  }
  for (const input of [startWeek, requiredWeek, originalLeadWeeks]) {
    if (input.kind === "assumption" && !input.rationale.trim()) throw new Error("Assumption requires a rationale");
  }
  const overlap = dependency.kind === "overlap" ? dependency.weeks : 0;
  const baselineWeek = dependency.kind === "unknown" ? null : projectedWeek(startWeek.value, originalLeadWeeks.value, overlap);
  const calculate = (evidence: ReplyPackageFacts) => {
    const lead = factValue(evidence.leadWeeks);
    const basis = factValue(evidence.basis);
    const certainty = factValue(evidence.certainty);
    const unknowns: string[] = [];
    if (dependency.kind === "unknown") unknowns.push("Dependency relationship is unknown");
    if (lead !== null && (!validWeek(lead) || lead === 0)) throw new Error("Invalid current lead time");
    if (lead === null) unknowns.push("Current lead time is unavailable");
    if (basis === null) unknowns.push("Lead-time basis is unavailable");
    else if (!sameLeadTimeBasis(basis, baseline.leadTimeBasis)) {
      unknowns.push(`Lead-time basis differs from the baseline trigger: "${leadingBasisClause(basis)}" against "${leadingBasisClause(baseline.leadTimeBasis)}"`);
    }
    if (certainty === null) unknowns.push("Lead-time certainty is unavailable");
    const week = unknowns.length ? null : projectedWeek(startWeek.value, lead!, overlap);
    return { evidence, unknowns, forecast: week === null ? null : {
      week, classification: certainty,
      exposure: week > requiredWeek.value ? "late" as const : "on_or_before_need" as const,
      weeksBeyondNeed: Math.max(0, week - requiredWeek.value),
      status: "conditional" as const,
    } };
  };
  const result = calculate(current);
  const prior = previous ? calculate(previous) : null;
  return freezeSnapshot({
    packageCode: current.code,
    baseline,
    baselineWeek,
    ...result,
    previous: prior,
    changeFromPreviousWeeks: result.forecast && prior?.forecast ? result.forecast.week - prior.forecast.week : null,
    ruleVersion: "package-week-v1" as const,
    scope: "package_dependency_only" as const,
  });
}
