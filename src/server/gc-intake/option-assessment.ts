import { z } from "zod";
import { sameLeadTimeBasis } from "./procurement-forecast";

const text = z.string().trim().min(1).max(500);
const scenarioText = z.string().trim().min(1).max(1000);
const week = z.number().int().min(0).max(10000);
const source = z.strictObject({ artifactId: text, providerSourceId: text, location: text });
const unknown = z.strictObject({ state: z.literal("unknown"), reason: text, source: source.optional() });
const fact = <T extends z.ZodType>(value: T) => z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("known"), value, source }), unknown,
]);
const constraint = fact(z.boolean());
const lead = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("known"),
    value: z.strictObject({ weeks: week.refine((value) => value > 0), basis: text,
      classification: z.enum(["estimate", "commitment"]) }), source, basisSource: source.optional() }),
  unknown,
]);
const cost = fact(z.strictObject({ minorUnits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  currency: z.string().regex(/^[A-Z]{3}$/) }));
const scenarioSchema = z.strictObject({
  unit: z.literal("project_week"), origin: scenarioText, startWeek: week, requiredWeek: week, leadTimeBasis: text,
  dependency: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("sequential"), rationale: scenarioText }),
    z.strictObject({ kind: z.literal("overlap"), weeks: week, rationale: scenarioText }),
    z.strictObject({ kind: z.literal("unknown"), reason: scenarioText }),
  ]),
  rationale: scenarioText,
});
const optionSchema = z.strictObject({
  id: text, name: text,
  compliance: constraint, capacity: constraint, specification: constraint, approval: constraint,
  lead, cost,
  forecast: z.union([z.null(), z.strictObject({
    week, status: z.literal("conditional"), scope: z.literal("package_dependency_only"),
    ruleVersion: z.literal("package-week-v1"),
  })]),
});
const assessmentSchema = z.strictObject({
  scenario: scenarioSchema,
  referenceOptionId: text,
  options: z.array(optionSchema).min(1).max(20),
});

export type OptionAssessmentInput = z.input<typeof assessmentSchema>;

export function assessProcurementOptions(input: OptionAssessmentInput) {
  const { scenario, referenceOptionId, options } = assessmentSchema.parse(input);
  if (new Set(options.map((option) => option.id)).size !== options.length) throw new Error("Option IDs must be unique");
  const reference = options.find((option) => option.id === referenceOptionId);
  if (!reference) throw new Error("Reference option is missing");
  const overlap = scenario.dependency.kind === "overlap" ? scenario.dependency.weeks : 0;
  if (overlap > scenario.startWeek) throw new Error("Overlap exceeds start week");
  const gapsOrder = ["compliance", "capacity", "specification", "approval", "lead", "dependency", "cost"] as const;
  const assessments = options.map((option) => {
    const gaps: { field: typeof gapsOrder[number]; reason: string; source?: z.infer<typeof source> }[] = [];
    const blocks: { field: string; source: z.infer<typeof source> }[] = [];
    for (const field of ["compliance", "capacity", "specification", "approval"] as const) {
      const item = option[field];
      if (item.state === "unknown") gaps.push({ field, reason: item.reason, ...(item.source ? { source: item.source } : {}) });
      else if (!item.value) blocks.push({ field, source: item.source });
    }
    for (const field of ["lead", "cost"] as const) {
      const item = option[field];
      if (item.state === "unknown") gaps.push({ field, reason: item.reason, ...(item.source ? { source: item.source } : {}) });
    }
    if (scenario.dependency.kind === "unknown") gaps.push({ field: "dependency", reason: scenario.dependency.reason });
    const matchingBasis = option.lead.state === "known" && sameLeadTimeBasis(option.lead.value.basis, scenario.leadTimeBasis);
    if (option.lead.state === "known" && !matchingBasis) gaps.push({ field: "lead", reason: "Lead-time basis does not match the scenario",
      source: option.lead.basisSource ?? option.lead.source });
    const calculatedWeek = scenario.dependency.kind !== "unknown" && option.lead.state === "known" && matchingBasis
      ? scenario.startWeek + option.lead.value.weeks - overlap : null;
    if (calculatedWeek !== null && calculatedWeek > 10000) throw new Error("Forecast exceeds project-week horizon");
    if ((option.forecast?.week ?? null) !== calculatedWeek) throw new Error("Forecast does not match the scenario and cited lead");
    const forecast = option.forecast ? {
      ...option.forecast,
      varianceToNeedWeeks: option.forecast.week - scenario.requiredWeek,
    } : null;
    const tradeoffs: { kind: "schedule" | "cost"; difference: number; unit: string; sources: z.infer<typeof source>[] }[] = [];
    if (option.forecast && reference.forecast && option.lead.state === "known" && reference.lead.state === "known") {
      tradeoffs.push({ kind: "schedule", difference: option.forecast.week - reference.forecast.week,
        unit: "weeks", sources: [option.lead.source, reference.lead.source] });
    }
    if (option.cost.state === "known" && reference.cost.state === "known"
      && option.cost.value.currency === reference.cost.value.currency) {
      tradeoffs.push({ kind: "cost", difference: option.cost.value.minorUnits - reference.cost.value.minorUnits,
        unit: option.cost.value.currency + "_minor", sources: [option.cost.source, reference.cost.source] });
    }
    gaps.sort((a, b) => gapsOrder.indexOf(a.field) - gapsOrder.indexOf(b.field));
    const costComparison = option.cost.state !== "known" || reference.cost.state !== "known" ? "unknown" as const
      : option.cost.value.currency !== reference.cost.value.currency ? "incompatible_currency" as const : "comparable" as const;
    return { id: option.id, name: option.name, evidence: option, forecast, gaps, blocks, tradeoffs, costComparison,
      viability: blocks.length ? "blocked" as const : gaps.length ? "unknown" as const : "conditionally_viable" as const,
      mostConsequentialGap: gaps[0] ?? null };
  });
  return { scenario, referenceOptionId, assessments, gapPriority: gapsOrder,
    scope: "assessment_only" as const, selection: null, commitment: false as const };
}
