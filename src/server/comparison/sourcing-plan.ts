import { compareDecimals, multiply, subtractMoney, sumMoney } from "../money";
import { validatePackageOffer, type NormalizedOffer, type OfferSchedule, type QuoteIssue } from "../quotes/validation";
import type { ComparatorInput, LineCell, OfferInput, OfferResult, QuoteInput, RequestedItem } from "./comparator";

export const SOURCING_PLAN_VERSION = "sourcing-plan-5";
export const DEFAULT_PLAN_POLICY = { maxExpansions: 20_000, minOffersPerLine: 2 } as const;
export interface PlanPolicy { maxExpansions: number; minOffersPerLine: number }

type PlanSchedule =
  | { kind: "date"; value: string }
  | { kind: "lead_time"; value: number; trigger: Extract<OfferSchedule, { kind: "lead_time" }>["trigger"] };
type PlanNotice = "search_bound" | "coverage_gap" | "delivery_commitments_pending" | "no_exact_cover" | "thin_evidence" | "unresolved_quote" | "mixed_cost_basis" | "incomparable_schedule" | "unresolved_scope";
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
  coverage: { requestedId: string; eligibleRfqIds: string[]; pendingDeliveryRfqIds?: string[] }[];
  offers: {
    rfqId: string; decision: OfferDecision; issues: (QuoteIssue | "tax_basis_mismatch" | "search_limit_hit")[];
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
const scheduleKey = (schedule: PlanSchedule | OfferSchedule | null) =>
  schedule?.kind === "lead_time" ? schedule.trigger : schedule?.kind ?? "unknown";
const byCost = (a: Candidate, b: Candidate) =>
  compareDecimals(a.evaluation.landedTotal, b.evaluation.landedTotal) || byId(a.offer.rfqId, b.offer.rfqId);

/** Independent lots have identical quote scopes within each lot and no overlap between lots. */
function independentLots(candidates: Candidate[]): Candidate[][] | null {
  const groups = new Map<string, Candidate[]>();
  const owners = new Map<string, string>();
  for (const candidate of candidates) {
    const ids = candidate.requested.map(({ id }) => id).sort(byId);
    const key = JSON.stringify(ids);
    const group = groups.get(key);
    if (group) group.push(candidate);
    else {
      for (const id of ids) {
        if (owners.has(id)) return null;
        owners.set(id, key);
      }
      groups.set(key, [candidate]);
    }
  }
  return [...groups.values()];
}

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
  const candidates: Candidate[] = [];
  const pendingDelivery = new Map<string, string[]>();
  const evaluated = offers.map((offer) => {
    const check = validatePackageOffer(input, offer, scope);
    if (check.normalized) {
      const candidate = { ...check.normalized, offer };
      candidates.push(candidate);
      for (const line of candidate.requested) byLine.get(line.id)!.push(candidate);
    } else if (check.issues.length === 1 && check.issues[0] === "need_by_unverified") {
      for (const id of new Set(offer.askedIds)) {
        const pending = pendingDelivery.get(id) ?? [];
        pending.push(offer.rfqId);
        pendingDelivery.set(id, pending);
      }
    }
    return { offer, ...check };
  });
  const coverage = requested.map(({ id }) => ({
    requestedId: id, eligibleRfqIds: byLine.get(id)!.map(({ offer }) => offer.rfqId), pendingDeliveryRfqIds: pendingDelivery.get(id) ?? [],
  }));
  const lineOrder = [...byLine.keys()].sort((a, b) => byLine.get(a)!.length - byLine.get(b)!.length || byId(a, b));
  const missing = lineOrder.length === 0 || lineOrder.some((id) => byLine.get(id)!.length === 0);
  const notices: PlanNotice[] = [];
  if (input.unacknowledgedScopeRows?.length) notices.push("unresolved_scope");
  if (!coverage.length || coverage.some((line) => !line.eligibleRfqIds.length && !line.pendingDeliveryRfqIds.length)) notices.push("coverage_gap");
  if (coverage.some((line) => !line.eligibleRfqIds.length && line.pendingDeliveryRfqIds.length)) notices.push("delivery_commitments_pending");

  let expansions = 0;
  let boundHit = false;
  const byBasis = new Map<string, BasisChoices>();
  const cheapestContaining = new Map<string, string>();
  const chosen: Candidate[] = [];
  const covered = new Set<string>();
  const compare = (a: Choice, b: Choice) => compareDecimals(a.total, b.total) || byId(a.key, b.key);
  const record = (basis: string, selection: Candidate[]) => {
    const members = [...selection].sort((a, b) => byId(a.offer.rfqId, b.offer.rfqId));
    const total = sumMoney(members.map(({ evaluation }) => evaluation.landedTotal), input.currency);
    const schedule = planSchedule(members);
    const key = scheduleKey(schedule);
    const found = { candidates: members, total, schedule, scheduleKey: key, key: JSON.stringify(members.map(({ offer }) => offer.rfqId)) };
    for (const { offer } of members) {
      const prior = cheapestContaining.get(offer.rfqId);
      if (prior === undefined || compareDecimals(total, prior) < 0) cheapestContaining.set(offer.rfqId, total);
    }
    let choices = byBasis.get(basis);
    if (!choices) {
      choices = { best: found, quickestBySchedule: new Map(), schedules: new Set() };
      byBasis.set(basis, choices);
    } else if (compare(found, choices.best) < 0) choices.best = found;
    choices.schedules.add(key);
    if (schedule) {
      const prior = choices.quickestBySchedule.get(key);
      if (!prior || schedule.value < prior.schedule!.value ||
        (schedule.value === prior.schedule!.value && compare(found, prior) < 0)) {
        choices.quickestBySchedule.set(key, found);
      }
    }
  };
  function solveIndependent(lots: Candidate[][]) {
    if (!lots.length) return;
    for (const basis of new Set(lots[0]!.map((c) => c.basis))) {
      const options = lots.map((lot) => lot.filter((c) => c.basis === basis).sort(byCost));
      if (options.some((lot) => !lot.length)) continue;
      const cheapest = options.map((lot) => lot[0]!);
      // With no cross-lot dependencies, forcing one bid leaves every other lot's cheapest bid unchanged.
      for (const [i, lot] of options.entries()) for (const candidate of lot) {
        const forced = [...cheapest];
        forced[i] = candidate;
        record(basis, forced);
      }
      const schedule = planSchedule(cheapest);
      const key = scheduleKey(schedule);
      if (!schedule) continue;
      if (options.some((lot) => lot.some((c) => scheduleKey(c.schedule) !== key))) {
        // A different schedule basis in any viable lot also makes a complete plan incomparable.
        byBasis.get(basis)!.schedules.add("mixed");
        continue;
      }
      const quickest = options.map((lot) => lot.reduce((a, b) => a.schedule!.value <= b.schedule!.value ? a : b));
      const deadline = planSchedule(quickest)!.value;
      // Use the least expensive bids that still meet the fastest achievable package schedule.
      record(basis, options.map((lot) => lot.find((c) => c.schedule!.value <= deadline)!));
    }
  }
  function search(basis: string | null) {
    const next = lineOrder.find((id) => !covered.has(id));
    if (next === undefined) {
      record(basis!, chosen);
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
  if (!missing) {
    // A full-scope bid is already a complete plan and cannot combine with another bid.
    const whole = candidates.filter((c) => c.requested.length === requested.length);
    const partial = candidates.filter((c) => c.requested.length !== requested.length);
    const lots = candidates.length <= policy.maxExpansions ? independentLots(partial) : null;
    if (lots) {
      expansions = candidates.length;
      for (const c of whole) record(c.basis, [c]);
      if (lots.reduce((count, lot) => count + lot[0]!.requested.length, 0) === requested.length) solveIndependent(lots);
    } else {
      for (const options of byLine.values()) options.sort((a, b) => compareDecimals(
        multiply(a.evaluation.landedTotal, String(b.requested.length)),
        multiply(b.evaluation.landedTotal, String(a.requested.length)),
      ) || byCost(a, b));
      search(null);
    }
  }
  if (boundHit) notices.push("search_bound");
  if (!missing && !boundHit && byBasis.size === 0) notices.push("no_exact_cover");
  if (byBasis.size > 1) notices.push("mixed_cost_basis");
  const choices = byBasis.size === 1 ? byBasis.values().next().value : undefined;
  const best = choices?.best;
  if (choices && (choices.schedules.size > 1 || !choices.best.schedule)) notices.push("incomparable_schedule");
  if (!boundHit && best && coverage.some((line) => new Set(byLine.get(line.requestedId)!
    .filter((c) => c.basis === best.candidates[0]!.basis && cheapestContaining.has(c.offer.rfqId))
    .map(({ offer }) => offer.supplierId ?? offer.rfqId)).size < policy.minOffersPerLine)) notices.push("thin_evidence");
  if (evaluated.some(({ issues }) => issues.length && issues.every((issue) => unresolved.has(issue)))) notices.push("unresolved_quote");
  const fastest = choices?.best.schedule && choices.schedules.size === 1 ? choices.quickestBySchedule.get(choices.best.scheduleKey) : undefined;
  const faster = fastest?.schedule && best?.schedule && fastest.schedule.value < best.schedule.value ? fastest : undefined;
  const taxConflicts = new Set<string>();
  // Only diagnose a tax conflict if a same-delivery exact cover exists when tax is ignored.
  // Diagnostic work uses the remaining budget and cannot change the ranked result.
  let diagnosticBudget = policy.maxExpansions - expansions;
  if (!missing && !boundHit) for (const seed of candidates) {
    if (cheapestContaining.has(seed.offer.rfqId) || taxConflicts.has(seed.offer.rfqId) || diagnosticBudget === 0) continue;
    const [delivery] = JSON.parse(seed.basis) as [string, string];
    const sameDelivery = candidates.filter((c) => (JSON.parse(c.basis) as [string, string])[0] === delivery);
    if (!sameDelivery.some((c) => c.basis !== seed.basis)) continue;
    const allowed = new Set(sameDelivery);
    const assigned = new Set(seed.requested.map(({ id }) => id));
    const combination = [seed];
    function witness(): boolean {
      const next = lineOrder.find((id) => !assigned.has(id));
      if (next === undefined) return true;
      for (const c of byLine.get(next)!) {
        if (!allowed.has(c) || c.requested.some(({ id }) => assigned.has(id))) continue;
        if (diagnosticBudget === 0) return false;
        diagnosticBudget--;
        combination.push(c);
        for (const { id } of c.requested) assigned.add(id);
        if (witness()) return true;
        for (const { id } of c.requested) assigned.delete(id);
        combination.pop();
      }
      return false;
    }
    if (witness()) for (const { offer } of combination) {
      if (!cheapestContaining.has(offer.rfqId)) taxConflicts.add(offer.rfqId);
    }
  }
  return {
    version: SOURCING_PLAN_VERSION,
    evaluatedAt: input.evaluatedAt ?? `${input.asOfDate}T00:00:00.000Z`,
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
      const taxMismatch = taxConflicts.has(offer.rfqId);
      const decision = issues.length || taxMismatch ? "not_ranked" : best?.candidates.some((c) => c.offer.rfqId === offer.rfqId) ? "selected" :
        boundHit || byBasis.size > 1 ? "not_ranked" : total === null ? "no_feasible_combination" :
          compareDecimals(total, best!.total) === 0 ? "equal_cost_alternative" : "higher_plan_cost";
      const reason = taxMismatch ? "tax_basis_mismatch" :
        decision === "not_ranked" && !issues.length && boundHit ? "search_limit_hit" : null;
      return { rfqId: offer.rfqId, decision, issues: reason ? [...issues, reason] : issues, gaps, lowestCompletePlanTotal: total };
    }),
  };
}
