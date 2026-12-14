import { compareDecimals, decimalsEqual, divide, extend, isPositive, multiply, roundMoney, subtractMoney, sumMoney } from "../money";
import { ADJUSTMENTS, LEAD_TIME_TRIGGERS, type AdjustmentKey } from "../quotes/options";

/**
 * Deterministic quote comparison. Pure: the same input always gives the same result, with no clock,
 * database or randomness. Amounts are decimal strings; nothing here uses floating point.
 *
 * It never ranks an offer that is not like-for-like, never treats an unknown amount as zero, never
 * converts currency, never derives a delivery date, and never calls a lone comparable offer a winner.
 */
export const COMPARATOR_VERSION = "comparator-1";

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
  evidence: { kind: "artifact" | "pasted_excerpt" | "human_entry"; artifactId: string | null; filename: string | null; sourceRef: string | null };
  reviewedByName: string;
  lines: QuoteLineInput[];
}

export interface OfferInput {
  rfqId: string;
  rfqReference: string;
  rfqRevisionNo: number;
  supplierName: string;
  /** What the sent RFQ asked the supplier to price: delivered, pickup, or something described in words. */
  deliveryBasis: "delivered_to_site" | "supplier_pickup" | "other";
  deliveryLocation: string | null;
  deliveryNotes: string | null;
  /** False when the sent RFQ asked for an earlier scope revision than the one being compared. */
  scopeCurrent: boolean;
  /** Ids of the requested items this supplier was asked to price. */
  askedIds: string[];
  replyStatus: "awaiting" | "declined" | "no_bid" | "received";
  /** The active reviewed quote, if any. */
  quote: QuoteInput | null;
}

export interface ComparatorInput {
  /** Names as they were when compared. Labels only; they play no part in the comparison. */
  packageName: string;
  projectName: string;
  /** Calendar date (UTC) used to decide whether a quote has expired. */
  asOfDate: string;
  scopeRevisionNo: number;
  currency: string | null;
  needBy: string | null;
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

const sameUnit = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const emptyCell = (requestedId: string, state: CellState): LineCell => ({
  requestedId,
  state,
  quoteLineNos: [],
  quotedQuantity: null,
  quotedUnit: null,
  unitPrice: null,
  normalizedQuantity: null,
  normalizedUnitPrice: null,
  amount: null,
  conversion: null,
  substitution: null,
  sourceRef: null,
});

function cellFor(item: RequestedItem, asked: boolean, quote: QuoteInput): LineCell {
  if (!asked) return emptyCell(item.id, "not_asked");
  const pointing = quote.lines.filter((l) => l.match?.requestedId === item.id);
  const primary = pointing.filter((l) => l.match!.status === "matched" && !l.isAlternate);
  const nos = pointing.map((l) => l.position);
  if (primary.length === 0) {
    const state = pointing.some((l) => l.match!.status === "ambiguous") ? "unclear" : pointing.length > 0 ? "alternate_only" : "missing";
    return { ...emptyCell(item.id, state), quoteLineNos: nos };
  }
  if (primary.length > 1) {
    // Several quote lines for one requested item: shown, but Pier does not add or allocate them.
    return { ...emptyCell(item.id, "split"), quoteLineNos: nos };
  }
  const line = primary[0]!;
  const m = line.match!;
  const amount = extend(line.quantity, line.unitPrice, quote.currency);
  const base: LineCell = {
    ...emptyCell(item.id, "covered"),
    quoteLineNos: nos,
    quotedQuantity: line.quantity,
    quotedUnit: line.unit,
    unitPrice: line.unitPrice,
    amount,
    sourceRef: line.sourceRef,
    substitution: m.substitution === "none" ? null : { decidedBy: m.substitutionDecidedBy, note: m.substitutionNote },
  };
  const hasConversion = m.conversionFactor !== null && isPositive(m.conversionFactor) && Boolean(m.conversionEvidence?.trim());
  if (!sameUnit(line.unit, item.unit) && !hasConversion) return { ...base, state: "invalid_conversion" };
  if (m.conversionFactor !== null && !hasConversion) return { ...base, state: "invalid_conversion" };
  const factor = hasConversion ? m.conversionFactor! : "1";
  const normalizedQuantity = multiply(line.quantity, factor);
  const cell: LineCell = {
    ...base,
    normalizedQuantity,
    normalizedUnitPrice: divide(line.unitPrice, factor),
    conversion: hasConversion ? { factor, evidence: m.conversionEvidence! } : null,
  };
  if (m.substitution === "pending") return { ...cell, state: "substitution_pending" };
  if (m.substitution === "rejected") return { ...cell, state: "substitution_rejected" };
  // An unclear alternate is not part of the price, so it does not cast doubt on the matched line.
  if (pointing.some((l) => l.match!.status === "ambiguous" && !l.isAlternate)) return { ...cell, state: "unclear" };
  const order = compareDecimals(normalizedQuantity, item.quantity);
  return { ...cell, state: order === 0 ? "covered" : order < 0 ? "partial" : "excess" };
}

/** [one line, several lines] */
const CELL_REASONS: Record<Exclude<CellState, "covered">, [string, string]> = {
  partial: ["quotes less than the requested quantity", "quote less than the requested quantity"],
  excess: ["quotes more than the requested quantity", "quote more than the requested quantity"],
  missing: ["is not quoted", "are not quoted"],
  not_asked: ["was not requested from this supplier", "were not requested from this supplier"],
  unclear: ["has an unclear match", "have an unclear match"],
  alternate_only: ["is only offered as an alternate", "are only offered as alternates"],
  substitution_pending: ["is a substitution that has not been decided", "are substitutions that have not been decided"],
  substitution_rejected: ["is a rejected substitution", "are rejected substitutions"],
  invalid_conversion: ["is quoted in a different unit without an evidenced conversion", "are quoted in a different unit without an evidenced conversion"],
  split: ["is spread over several quote lines", "are spread over several quote lines"],
};

function evaluateOffer(input: ComparatorInput, offer: OfferInput): OfferResult {
  const q = offer.quote;
  const noLead = { days: null, trigger: "unknown" as const, source: null, evidence: "insufficient" as const };
  const blankAdjustments = Object.fromEntries(ADJUSTMENTS.map((k) => [k, { status: "unknown", amount: null, counted: false }])) as OfferResult["adjustments"];
  if (!q) {
    const why =
      offer.replyStatus === "declined"
        ? "The supplier declined to quote."
        : offer.replyStatus === "no_bid"
          ? "The supplier replied no bid."
          : offer.replyStatus === "received"
            ? "A quote was received but has not been reviewed."
            : "No reply has been recorded.";
    return {
      rfqId: offer.rfqId,
      state: "no_quote",
      reasons: [why],
      cautions: [],
      cells: input.requested.map((r) => emptyCell(r.id, offer.askedIds.includes(r.id) ? "missing" : "not_asked")),
      otherLines: [],
      coveredSubtotal: null,
      adjustments: blankAdjustments,
      landedTotal: null,
      taxTreatment: "unknown",
      leadTime: noLead,
    };
  }

  const reasons: string[] = [];
  const cautions: string[] = [];
  const asked = new Set(offer.askedIds);
  const cells = input.requested.map((r) => cellFor(r, asked.has(r.id), q));

  if (offer.replyStatus === "declined" || offer.replyStatus === "no_bid") {
    reasons.push(`The supplier's latest reply is ${offer.replyStatus === "declined" ? "declined" : "no bid"}, after this quote.`);
  }
  if (!offer.scopeCurrent) reasons.push(`The RFQ sent to this supplier asked for an earlier scope than revision ${input.scopeRevisionNo}.`);
  if (!q.answersCurrentRfqRevision) reasons.push(`The reviewed quote answers an earlier RFQ revision than revision ${offer.rfqRevisionNo}, the one last sent.`);

  const byState = new Map<CellState, number[]>();
  input.requested.forEach((r, i) => {
    const state = cells[i]!.state;
    if (state !== "covered") byState.set(state, [...(byState.get(state) ?? []), r.position]);
  });
  for (const [state, positions] of byState) {
    const [one, many] = CELL_REASONS[state as Exclude<CellState, "covered">];
    reasons.push(positions.length === 1 ? `Requested line ${positions[0]} ${one}.` : `Requested lines ${positions.join(", ")} ${many}.`);
  }

  if (q.currency === null || input.currency === null || q.currency !== input.currency) {
    reasons.push(`The quote is in ${q.currency ?? "an unstated currency"} and the package is in ${input.currency ?? "an unstated currency"}. Pier does not convert currency.`);
  }
  if (q.validUntil !== null && q.validUntil < input.asOfDate) reasons.push(`The quote expired on ${q.validUntil}.`);
  if (q.validUntil === null) cautions.push("The quote states no validity date.");

  const adjustments = {} as OfferResult["adjustments"];
  const unknown: string[] = [];
  const LABELS: Record<AdjustmentKey, string> = { freight: "freight", tax: "tax", fees: "other fees", discount: "discount" };
  for (const key of ADJUSTMENTS) {
    const a = q.adjustments[key];
    const taxInPrices = key === "tax" && q.taxBasis === "inclusive";
    if (a.status === "unknown" && !taxInPrices) unknown.push(LABELS[key]);
    adjustments[key] = {
      status: a.status,
      amount: a.status === "known" ? roundMoney(a.amount!, q.currency) : null,
      counted: a.status === "known" && !taxInPrices,
    };
  }
  if (unknown.length > 0) reasons.push(`Not stated: ${unknown.join(", ")}. An unknown amount is not treated as zero.`);

  let taxTreatment: OfferResult["taxTreatment"] = "unknown";
  if (q.taxBasis === "unknown") reasons.push("The quote does not say whether its prices include tax.");
  else if (q.taxBasis === "inclusive") {
    taxTreatment = "included";
    if (q.adjustments.tax.status === "known") cautions.push("Tax is stated but already included in the prices, so it is not added again.");
  } else if (q.adjustments.tax.status === "known") taxTreatment = "included";
  else if (q.adjustments.tax.status === "not_applicable") taxTreatment = "excluded";

  const otherLines: OfferResult["otherLines"] = [];
  for (const l of q.lines) {
    const amount = extend(l.quantity, l.unitPrice, q.currency);
    const why =
      l.match === null || l.match.status === "unmatched"
        ? "Not requested"
        : l.match.status === "ambiguous"
          ? "Unclear"
          : l.isAlternate
            ? "Alternate"
            : null;
    if (why) otherLines.push({ position: l.position, description: l.description, amount, why });
  }
  const extras = otherLines.filter((o) => o.why === "Not requested").length;
  if (extras > 0) cautions.push(`${extras} quoted ${extras === 1 ? "line was" : "lines were"} not requested and ${extras === 1 ? "is" : "are"} left out of the total.`);
  if (cells.some((c) => c.state === "covered" && c.substitution)) cautions.push("Includes an approved substitution.");
  if (cells.some((c) => c.state === "covered" && c.conversion)) cautions.push("Includes a unit conversion entered by the buyer.");

  const coveredAmounts = cells.filter((c) => c.state === "covered").map((c) => c.amount!);
  const coveredSubtotal = sumMoney(coveredAmounts, q.currency);
  const comparable = reasons.length === 0;
  const landedTotal = comparable
    ? sumMoney(
        [
          coveredSubtotal,
          ...ADJUSTMENTS.filter((k) => adjustments[k].counted).map((k) => (k === "discount" ? `-${adjustments[k].amount!}` : adjustments[k].amount!)),
        ],
        q.currency,
      )
    : null;

  const stated = q.leadTimeDays !== null && q.leadTimeTrigger !== "unknown";
  if (!stated) cautions.push(q.leadTimeDays === null ? "No lead time is stated." : "The lead time has no stated starting point.");
  return {
    rfqId: offer.rfqId,
    state: comparable ? "comparable" : "not_comparable",
    reasons,
    cautions,
    cells,
    otherLines,
    coveredSubtotal,
    adjustments,
    landedTotal,
    taxTreatment,
    leadTime: { days: q.leadTimeDays, trigger: q.leadTimeTrigger, source: q.leadTimeSource, evidence: stated ? "stated" : "insufficient" },
  };
}

export function compare(input: ComparatorInput): ComparisonResult {
  const offers = input.offers.map((o) => evaluateOffer(input, o));
  const name = new Map(input.offers.map((o) => [o.rfqId, o.supplierName]));
  const comparable = offers.filter((o) => o.state === "comparable");
  const comparableRfqIds = comparable.map((o) => o.rfqId);
  const currency = input.currency;
  const schedule =
    (input.needBy ? `The package need-by date is ${input.needBy}. ` : "The package has no need-by date. ") +
    "Lead times run from each supplier's stated starting point, so Pier does not work out delivery dates or say whether an offer meets the date.";
  const summary = (kind: SummaryKind, statements: string[], extra: Partial<ComparisonResult["summary"]> = {}): ComparisonResult => ({
    comparatorVersion: COMPARATOR_VERSION,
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
  const s = result.summary;
  if (s.suggestedRfqId === rfqId) return "selected";
  if (s.kind === "tie" && s.lowestCostRfqIds.includes(rfqId)) return "selected";
  if (s.kind === "tradeoff" && (s.lowestCostRfqIds.includes(rfqId) || s.tradeoffRfqIds.includes(rfqId))) return "selected";
  return "override";
}
