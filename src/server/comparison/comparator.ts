import { compareDecimals, decimalsEqual, subtractMoney } from "../money";
import { evaluateOffer } from "../quotes/normalization";
import { LEAD_TIME_TRIGGERS, type AdjustmentKey } from "../quotes/options";
import { solveSourcingPlan, type PlanPolicy, type SourcingPlanResult } from "./sourcing-plan";

/**
 * Deterministic quote comparison. Pure: the same input always gives the same result, with no clock,
 * database or randomness. Amounts are decimal strings; nothing here uses floating point.
 *
 * It never ranks an offer that is not like-for-like, never treats an unknown amount as zero, never
 * converts currency, never derives a delivery date, and never calls a lone comparable offer a winner.
 */
export const COMPARATOR_VERSION = "comparator-4";

export interface RequestedItem {
  id: string;
  position: number;
  itemRef: string | null;
  description: string;
  spec: string | null;
  quantity: string;
  unit: string;
}

export interface QuoteLineInput {
  position: number;
  description: string;
  supplierItemRef: string | null;
  quantity: string;
  unit: string;
  unitPrice: string;
  quotedLineTotal?: string | null;
  isAlternate: boolean;
  sourceRef: string | null;
  match: {
    status: "matched" | "unmatched" | "ambiguous";
    requestedId: string | null;
    conversionFactor: string | null;
    conversionEvidence: string | null;
    substitution: "none" | "pending" | "approved" | "rejected";
    substitutionDecidedBy: string | null;
    substitutionNote: string | null;
  } | null;
}

export interface QuoteInput {
  id: string;
  revisionNo: number;
  /** False when the quote answers an RFQ revision that has since been replaced. */
  answersCurrentRfqRevision: boolean;
  supplierQuoteRef: string | null;
  quoteDate: string | null;
  validUntil: string | null;
  currency: string | null;
  taxBasis: "exclusive" | "inclusive" | "unknown";
  adjustments: Record<AdjustmentKey, { status: "unknown" | "not_applicable" | "known"; amount: string | null }>;
  quotedTotal: string | null;
  leadTimeDays: number | null;
  leadTimeTrigger: keyof typeof LEAD_TIME_TRIGGERS;
  leadTimeSource: string | null;
  paymentTerms: string | null;
  deliveryTerms: string | null;
  /** Accepted, source-linked facts, not instructions extracted from quote text. */
  commercialTerms?: {
    sourceRef: string;
    minimumOrderSubtotal?: string;
    bundleRequestedIds?: string[];
    unsupported?: string[];
  };
  deliveryCommitment?: { latestDate: string; sourceRef: string };
  evidence: { kind: "artifact" | "pasted_excerpt" | "human_entry"; artifactId: string | null; filename: string | null; sourceRef: string | null };
  reviewedByName: string;
  lines: QuoteLineInput[];
}

export interface OfferInput {
  rfqId: string;
  rfqReference: string;
  rfqRevisionNo: number;
  supplierName: string;
  supplierId?: string;
  /** Need-by date on the sent RFQ, when captured. */
  needBy?: string | null;
  /** What the sent RFQ asked the supplier to price: delivered, pickup, or something described in words. */
  deliveryBasis: "delivered_to_site" | "supplier_pickup" | "other";
  deliveryLocation: string | null;
  deliveryNotes: string | null;
  /** False when the sent RFQ asked for an earlier scope revision than the one being compared. */
  scopeCurrent: boolean;
  /** Ids of the requested items this supplier was asked to price. */
  askedIds: string[];
  replyStatus: "awaiting" | "declined" | "no_bid" | "received";
  replyIngestionPending?: boolean;
  /** The active reviewed quote, if any. */
  quote: QuoteInput | null;
}

export interface ComparatorInput {
  /** Names as they were when compared. Labels only; they play no part in the comparison. */
  packageName: string;
  projectName: string;
  /** Calendar date (UTC) used to decide whether a quote has expired. */
  asOfDate: string;
  /** UTC evaluation instant, pinned alongside the UTC date used by day-granular quote rules. */
  evaluatedAt?: string;
  scopeRevisionNo: number;
  unacknowledgedScopeRows?: number[];
  currency: string | null;
  needBy: string | null;
  packageDelivery?: Pick<OfferInput, "deliveryBasis" | "deliveryLocation" | "deliveryNotes">;
  sourcingPlanPolicy?: PlanPolicy;
  requested: RequestedItem[];
  offers: OfferInput[];
}

export type CellState =
  | "covered"
  | "partial"
  | "excess"
  | "missing"
  | "not_asked"
  | "unclear"
  | "alternate_only"
  | "substitution_pending"
  | "substitution_rejected"
  | "invalid_conversion"
  | "split";

export interface LineCell {
  requestedId: string;
  state: CellState;
  /** Quote line numbers that point at this requested item. */
  quoteLineNos: number[];
  quotedQuantity: string | null;
  quotedUnit: string | null;
  unitPrice: string | null;
  /** Quantity and unit price expressed in the requested unit, using the evidenced conversion. */
  normalizedQuantity: string | null;
  normalizedUnitPrice: string | null;
  /** Quantity times unit price, rounded once. Counted in the landed total only when the cell is covered. */
  amount: string | null;
  conversion: { factor: string; evidence: string } | null;
  substitution: { decidedBy: string | null; note: string | null } | null;
  sourceRef: string | null;
}

export interface OfferResult {
  rfqId: string;
  state: "comparable" | "not_comparable" | "no_quote";
  /** Why the offer is not ranked. Empty when comparable. */
  reasons: string[];
  /** Things the buyer should know that do not stop the comparison. */
  cautions: string[];
  cells: LineCell[];
  /** Quote lines that are not counted against any requested item. */
  otherLines: { position: number; description: string; amount: string; why: string }[];
  /** Sum of the amounts on covered lines. Shown even when the offer is not comparable. */
  coveredSubtotal: string | null;
  adjustments: Record<AdjustmentKey, { status: "unknown" | "not_applicable" | "known"; amount: string | null; counted: boolean }>;
  /** Covered lines plus known adjustments. Only set for a comparable offer. */
  landedTotal: string | null;
  /** Whether the landed total includes tax. */
  taxTreatment: "included" | "excluded" | "unknown";
  leadTime: { days: number | null; trigger: keyof typeof LEAD_TIME_TRIGGERS; source: string | null; evidence: "stated" | "insufficient" };
}

export type SummaryKind = "none_comparable" | "single_comparable" | "mixed_tax_basis" | "mixed_delivery_basis" | "tie" | "tradeoff" | "lowest_cost";

export interface ComparisonResult {
  comparatorVersion: string;
  /** Absent on snapshots written by comparator-1. */
  sourcingPlan?: SourcingPlanResult;
  offers: OfferResult[];
  summary: {
    kind: SummaryKind;
    comparableRfqIds: string[];
    lowestCostRfqIds: string[];
    /** Set only when lead times share one stated trigger across every comparable offer. */
    fastestRfqIds: string[];
    /** In a tradeoff: offers that are faster than the lowest-cost one and not beaten on both cost and time by another. */
    tradeoffRfqIds: string[];
    /** The one offer Pier can point to on comparable evidence, or null. Never set for a lone comparable offer. */
    suggestedRfqId: string | null;
    statements: string[];
    schedule: string;
  };
}

export function compare(input: ComparatorInput): ComparisonResult {
  const offers = input.offers.map((o) => evaluateOffer(input, o));
  const sourcingPlan = solveSourcingPlan(input, input.sourcingPlanPolicy);
  const name = new Map(input.offers.map((o) => [o.rfqId, o.supplierName]));
  const comparable = offers.filter((o) => o.state === "comparable");
  const comparableRfqIds = comparable.map((o) => o.rfqId);
  const currency = input.currency;
  const schedule =
    (input.needBy ? `The package need-by date is ${input.needBy}. ` : "The package has no need-by date. ") +
    "Lead times run from each supplier's stated starting point, so Pier does not work out delivery dates or say whether an offer meets the date.";
  const summary = (kind: SummaryKind, statements: string[], extra: Partial<ComparisonResult["summary"]> = {}): ComparisonResult => ({
    comparatorVersion: COMPARATOR_VERSION,
    sourcingPlan,
    offers,
    summary: { kind, comparableRfqIds, lowestCostRfqIds: [], fastestRfqIds: [], tradeoffRfqIds: [], suggestedRfqId: null, statements, schedule, ...extra },
  });

  if (comparable.length === 0) {
    return summary("none_comparable", ["No offer is comparable yet, so there is nothing to rank. The reasons are listed under each supplier."]);
  }
  if (comparable.length === 1) {
    const only = comparable[0]!;
    return summary("single_comparable", [
      `${name.get(only.rfqId)} is the only comparable offer, at ${only.landedTotal} ${currency}. With nothing to compare it against, this is not a competitive result.`,
    ]);
  }
  // A pickup price leaves out transport the buyer still pays, so it is not set against a delivered price.
  const asked = comparable.map((o) => input.offers.find((i) => i.rfqId === o.rfqId)!);
  // Compared as the supplier read them: the sent RFQ collapses runs of spaces.
  const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const deliveries = new Set(asked.map((i) => JSON.stringify([i.deliveryBasis, flat(i.deliveryLocation), flat(i.deliveryNotes)])));
  if (deliveries.size > 1 || asked.some((i) => i.deliveryBasis === "other")) {
    return summary("mixed_delivery_basis", [
      "The comparable offers were not all asked for the same delivery (delivered, pickup, a different place, or different delivery notes), so their totals are not ranked against each other. Each RFQ shows what it asked for.",
    ]);
  }
  if (new Set(comparable.map((o) => o.taxTreatment)).size > 1) {
    return summary("mixed_tax_basis", [
      "Some comparable totals include tax and others do not, so they are not ranked against each other. Each total is shown with its tax treatment.",
    ]);
  }

  const lowest = comparable.reduce((a, b) => (compareDecimals(b.landedTotal!, a.landedTotal!) < 0 ? b : a)).landedTotal!;
  const lowestOffers = comparable.filter((o) => decimalsEqual(o.landedTotal!, lowest));
  const lowestCostRfqIds = lowestOffers.map((o) => o.rfqId);

  // Lead times can be set side by side only when every comparable offer states one, from the same starting point.
  const triggers = new Set(comparable.map((o) => o.leadTime.trigger));
  const leadComparable = comparable.every((o) => o.leadTime.evidence === "stated") && triggers.size === 1 && !triggers.has("other");
  const minDays = leadComparable ? Math.min(...comparable.map((o) => o.leadTime.days!)) : null;
  const fastestRfqIds = minDays === null ? [] : comparable.filter((o) => o.leadTime.days === minDays).map((o) => o.rfqId);
  const leadNote = leadComparable
    ? null
    : "Lead times cannot be set side by side: they are missing, or start from different points. Cost is the only like-for-like measure here.";

  if (lowestOffers.length > 1) {
    return summary(
      "tie",
      [`${lowestOffers.map((o) => name.get(o.rfqId)).join(" and ")} are tied for the lowest landed total, at ${lowest} ${currency}.`, ...(leadNote ? [leadNote] : [])],
      { lowestCostRfqIds, fastestRfqIds },
    );
  }
  const best = lowestOffers[0]!;
  const statements = [`${name.get(best.rfqId)} has the lowest landed total, at ${lowest} ${currency}.`];
  const trigger = LEAD_TIME_TRIGGERS[best.leadTime.trigger].toLowerCase();
  const faster = leadComparable ? comparable.filter((o) => o.leadTime.days! < best.leadTime.days!) : [];
  for (const o of faster) {
    statements.push(
      `${name.get(o.rfqId)} is ${best.leadTime.days! - o.leadTime.days!} days faster (${o.leadTime.days} against ${best.leadTime.days} days ${trigger}) and costs ${subtractMoney(o.landedTotal!, lowest, currency)} ${currency} more.`,
    );
  }
  if (faster.length > 0) {
    statements.push("Which matters more is the buyer's call; Pier does not score cost against time.");
    const beaten = (o: OfferResult) =>
      comparable.some((x) => {
        const cost = compareDecimals(x.landedTotal!, o.landedTotal!);
        return x !== o && cost <= 0 && x.leadTime.days! <= o.leadTime.days! && (cost < 0 || x.leadTime.days! < o.leadTime.days!);
      });
    const tradeoffRfqIds = faster.filter((o) => !beaten(o)).map((o) => o.rfqId);
    return summary("tradeoff", statements, { lowestCostRfqIds, fastestRfqIds, tradeoffRfqIds });
  }
  if (leadNote) statements.push(leadNote);
  else statements.push(`No comparable offer is faster (${best.leadTime.days} days ${trigger}).`);
  return summary("lowest_cost", statements, { lowestCostRfqIds, fastestRfqIds, suggestedRfqId: best.rfqId });
}

/**
 * How a buyer's choice relates to the comparison. Picking what the comparable evidence supports is
 * "selected"; anything else the buyer can still choose, but it is recorded as an override.
 */
export function classifyChoice(result: ComparisonResult, rfqId: string): "selected" | "override" | null {
  const offer = result.offers.find((o) => o.rfqId === rfqId);
  if (!offer || offer.state === "no_quote") return null;
  const plan = result.sourcingPlan;
  if (plan) {
    return plan.status === "recommended" && plan.best?.offers.length === 1 &&
      plan.best.offers[0]?.rfqId === rfqId ? "selected" : "override";
  }
  const s = result.summary;
  if (s.suggestedRfqId === rfqId) return "selected";
  if (s.kind === "tie" && s.lowestCostRfqIds.includes(rfqId)) return "selected";
  if (s.kind === "tradeoff" && (s.lowestCostRfqIds.includes(rfqId) || s.tradeoffRfqIds.includes(rfqId))) return "selected";
  return "override";
}
