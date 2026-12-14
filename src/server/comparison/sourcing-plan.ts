import { compareDecimals, subtractMoney, sumMoney } from "../money";
import { validatePackageOffer, type NormalizedOffer, type OfferSchedule, type QuoteIssue } from "../quotes/validation";
import type { ComparatorInput, LineCell, OfferInput, OfferResult, QuoteInput, RequestedItem } from "./comparator";

export const SOURCING_PLAN_VERSION = "sourcing-plan-1";
export const DEFAULT_PLAN_POLICY = { maxExpansions: 20_000, minOffersPerLine: 2 } as const;
export interface PlanPolicy { maxExpansions: number; minOffersPerLine: number }

type PlanSchedule =
  | { kind: "date"; value: string }
  | { kind: "lead_time"; value: number; trigger: Extract<OfferSchedule, { kind: "lead_time" }>["trigger"] };
type PlanNotice = "search_bound" | "coverage_gap" | "no_exact_cover" | "thin_evidence" | "unresolved_quote" | "mixed_cost_basis" | "incomparable_schedule";
type OfferDecision = "selected" | "equal_cost_alternative" | "higher_plan_cost" | "no_feasible_combination" | "not_ranked";

export interface PackagePlan {
  landedTotal: string;
  supplierCount: number;
  basis: { delivery: string; tax: OfferResult["taxTreatment"] };
  schedule: PlanSchedule | null;
  offers: {
    rfqId: string;
    supplierId: string | null;
    supplierName: string;
    quoteRevisionId: string;
    evidence: QuoteInput["evidence"];
    commercialTerms: QuoteInput["commercialTerms"] | null;
    schedule: OfferSchedule | null;
    adjustments: OfferResult["adjustments"];
    subtotal: string;
    landedTotal: string;
    assignments: { requested: RequestedItem; quoteLine: LineCell }[];
  }[];
}

export interface SourcingPlanResult {
  version: string;
  evaluatedAt: string;
  currency: string | null;
  policy: PlanPolicy;
  status: "recommended" | "provisional" | "no_complete_plan";
  notices: PlanNotice[];
  best: PackagePlan | null;
  fasterAlternative: { plan: PackagePlan; costPremium: string } | null;
  search: { expansions: number; boundHit: boolean };
  coverage: { requestedId: string; eligibleRfqIds: string[] }[];
  offers: {
    rfqId: string; decision: OfferDecision; issues: QuoteIssue[];
    gaps: { requestedId: string; reason: QuoteIssue }[];
    lowestCompletePlanTotal: string | null;
  }[];
}

type Candidate = NormalizedOffer & { offer: OfferInput };
type Choice = { candidates: Candidate[]; total: string; schedule: PlanSchedule | null; scheduleKey: string; key: string };
type BasisChoices = { best: Choice; quickestBySchedule: Map<string, Choice>; schedules: Set<string> };
const byId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const unresolved = new Set<QuoteIssue>([
  "unsupported_terms", "unknown_freight", "unknown_adjustments", "unknown_tax", "invalid_price",
  "unexplained_quote_total", "unexplained_line_total", "need_by_unverified",
]);

function planSchedule(candidates: Candidate[]): PlanSchedule | null {
  const first = candidates[0]?.schedule;
  if (!first) return null;
  if (first.kind === "date") {
    let latest = first.value;
    for (const { schedule } of candidates) {
      if (schedule?.kind !== "date") return null;
      if (schedule.value > latest) latest = schedule.value;
    }
    return { kind: "date", value: latest };
  }
  let longest = first.value;
  for (const { schedule } of candidates) {
    if (schedule?.kind !== "lead_time" || schedule.trigger !== first.trigger) return null;
    longest = Math.max(longest, schedule.value);
  }
  return { kind: "lead_time", value: longest, trigger: first.trigger };
}

function toPlan(choice: Choice): PackagePlan {
  const first = choice.candidates[0]!;
  const { deliveryBasis, deliveryLocation, deliveryNotes } = first.offer;
  return {
    landedTotal: choice.total,
    supplierCount: new Set(choice.candidates.map(({ offer }) => offer.supplierId ?? offer.rfqId)).size,
    basis: { delivery: [deliveryBasis, deliveryLocation, deliveryNotes].filter(Boolean).join(" — "), tax: first.evaluation.taxTreatment },
    schedule: choice.schedule,
    offers: choice.candidates.map(({ offer, evaluation, requested, schedule }) => ({
      rfqId: offer.rfqId,
      supplierId: offer.supplierId ?? null,
      supplierName: offer.supplierName,
      quoteRevisionId: offer.quote!.id,
      evidence: offer.quote!.evidence,
      commercialTerms: offer.quote!.commercialTerms ?? null,
      schedule,
      adjustments: evaluation.adjustments,
      subtotal: evaluation.coveredSubtotal!,
      landedTotal: evaluation.landedTotal,
      assignments: requested.map((line, i) => ({ requested: line, quoteLine: evaluation.cells[i]! })),
    })),
  };
}

/** Exact cover over awardable quote scopes, bounded by attempted expansions (never wall time). */
export function solveSourcingPlan(input: ComparatorInput, policy: PlanPolicy = DEFAULT_PLAN_POLICY): SourcingPlanResult {
  if (!Number.isSafeInteger(policy.maxExpansions) || policy.maxExpansions < 1 ||
      !Number.isSafeInteger(policy.minOffersPerLine) || policy.minOffersPerLine < 1) {
    throw new RangeError("Sourcing plan policy limits must be positive integers");
  }
  const requested = [...input.requested].sort((a, b) => byId(a.id, b.id));
  const scope = new Map(requested.map((r) => [r.id, r]));
  const offers = [...input.offers].sort((a, b) => byId(a.rfqId, b.rfqId));
  if (scope.size !== requested.length || new Set(offers.map((o) => o.rfqId)).size !== offers.length) {
    throw new RangeError("Sourcing plan line and offer IDs must be unique");
  }
  const byLine = new Map(requested.map(({ id }) => [id, [] as Candidate[]]));
  const evaluated = offers.map((offer) => {
    const check = validatePackageOffer(input, offer, scope);
    if (check.normalized) {
      const candidate = { ...check.normalized, offer };
      for (const line of candidate.requested) byLine.get(line.id)!.push(candidate);
    }
    return { offer, ...check };
  });
  const coverage = requested.map(({ id }) => ({ requestedId: id, eligibleRfqIds: byLine.get(id)!.map(({ offer }) => offer.rfqId) }));
  const lineOrder = [...byLine.keys()].sort((a, b) => byLine.get(a)!.length - byLine.get(b)!.length || byId(a, b));
  const missing = lineOrder.length === 0 || lineOrder.some((id) => byLine.get(id)!.length === 0);
  const notices: PlanNotice[] = [];
  if (missing) notices.push("coverage_gap");

  let expansions = 0;
  let boundHit = false;
  const byBasis = new Map<string, BasisChoices>();
  const cheapestContaining = new Map<string, string>();
  const chosen: Candidate[] = [];
  const covered = new Set<string>();
  const compare = (a: Choice, b: Choice) => compareDecimals(a.total, b.total) || byId(a.key, b.key);
  const record = (basis: string) => {
    const candidates = [...chosen].sort((a, b) => byId(a.offer.rfqId, b.offer.rfqId));
    const total = sumMoney(candidates.map(({ evaluation }) => evaluation.landedTotal), input.currency);
    const schedule = planSchedule(candidates);
    const scheduleKey = schedule?.kind === "lead_time" ? schedule.trigger : schedule?.kind ?? "unknown";
    const found = { candidates, total, schedule, scheduleKey, key: JSON.stringify(candidates.map(({ offer }) => offer.rfqId)) };
    for (const { offer } of candidates) {
      const prior = cheapestContaining.get(offer.rfqId);
      if (prior === undefined || compareDecimals(total, prior) < 0) cheapestContaining.set(offer.rfqId, total);
    }
    let choices = byBasis.get(basis);
    if (!choices) {
      choices = { best: found, quickestBySchedule: new Map(), schedules: new Set() };
      byBasis.set(basis, choices);
    } else if (compare(found, choices.best) < 0) choices.best = found;
    choices.schedules.add(scheduleKey);
    if (schedule) {
      const prior = choices.quickestBySchedule.get(scheduleKey);
      if (!prior || schedule.value < prior.schedule!.value ||
        (schedule.value === prior.schedule!.value && compare(found, prior) < 0)) {
        choices.quickestBySchedule.set(scheduleKey, found);
      }
    }
  };
  function search(basis: string | null) {
    const next = lineOrder.find((id) => !covered.has(id));
    if (next === undefined) {
      record(basis!);
      return;
    }
    for (const c of byLine.get(next)!) {
      if (c.basis !== (basis ?? c.basis) || c.requested.some(({ id }) => covered.has(id))) continue;
      if (expansions === policy.maxExpansions) {
        boundHit = true;
        return;
      }
      expansions++;
      chosen.push(c);
      for (const { id } of c.requested) covered.add(id);
      search(c.basis);
      for (const { id } of c.requested) covered.delete(id);
      chosen.pop();
      if (boundHit) return;
    }
  }
  if (!missing) search(null);
  if (boundHit) notices.push("search_bound");
  if (!missing && !boundHit && byBasis.size === 0) notices.push("no_exact_cover");
  if (byBasis.size > 1) notices.push("mixed_cost_basis");
  const choices = byBasis.size === 1 ? byBasis.values().next().value : undefined;
  const best = choices?.best;
  if (choices && (choices.schedules.size > 1 || !choices.best.schedule)) notices.push("incomparable_schedule");
  if (best && coverage.some((line) => new Set(byLine.get(line.requestedId)!
    .filter((c) => c.basis === best.candidates[0]!.basis && cheapestContaining.has(c.offer.rfqId))
    .map(({ offer }) => offer.supplierId ?? offer.rfqId)).size < policy.minOffersPerLine)) notices.push("thin_evidence");
  if (evaluated.some(({ issues }) => issues.length && issues.every((issue) => unresolved.has(issue)))) notices.push("unresolved_quote");
  const fastest = choices?.best.schedule && choices.schedules.size === 1 ? choices.quickestBySchedule.get(choices.best.scheduleKey) : undefined;
  const faster = fastest?.schedule && best?.schedule && fastest.schedule.value < best.schedule.value ? fastest : undefined;
  return {
    version: SOURCING_PLAN_VERSION,
    evaluatedAt: `${input.asOfDate}T00:00:00.000Z`,
    currency: input.currency,
    policy: { ...policy },
    status: !best && !boundHit && byBasis.size === 0 ? "no_complete_plan" : best && notices.length === 0 ? "recommended" : "provisional",
    notices,
    best: best ? toPlan(best) : null,
    fasterAlternative: faster ? { plan: toPlan(faster), costPremium: subtractMoney(faster.total, best!.total, input.currency) } : null,
    search: { expansions, boundHit },
    coverage,
    offers: evaluated.map(({ offer, issues, gaps }) => {
      const total = cheapestContaining.get(offer.rfqId) ?? null;
      const decision = issues.length ? "not_ranked" : best?.candidates.some((c) => c.offer.rfqId === offer.rfqId) ? "selected" :
        boundHit || byBasis.size > 1 ? "not_ranked" : total === null ? "no_feasible_combination" :
          compareDecimals(total, best!.total) === 0 ? "equal_cost_alternative" : "higher_plan_cost";
      return { rfqId: offer.rfqId, decision, issues, gaps, lowestCompletePlanTotal: total };
    }),
  };
}
