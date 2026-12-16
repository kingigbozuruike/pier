import type { CellState, ComparatorInput, LineCell, OfferInput, OfferResult, QuoteInput, RequestedItem } from "../comparison/comparator";
import { compareDecimals, divide, extend, isPlainDecimal, isPositive, multiply, roundMoney, sumMoney } from "../money";
import { ADJUSTMENTS, type AdjustmentKey } from "./options";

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

export function normalizeLine(item: RequestedItem, asked: boolean, quote: QuoteInput): LineCell {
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
  const hasConversion = m.conversionFactor !== null && isPlainDecimal(m.conversionFactor) &&
    isPositive(m.conversionFactor) && Boolean(m.conversionEvidence?.trim());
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
  if (m.substitution === "pending" || (m.substitution === "approved" && !m.substitutionDecidedBy?.trim())) {
    return { ...cell, state: "substitution_pending" };
  }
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

const pendingReply = "A reply was received but could not yet be read. Pier will retry processing it, and the recommendation may change.";

export function evaluateOffer(input: ComparatorInput, offer: OfferInput): OfferResult {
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
      reasons: offer.replyIngestionPending
        ? (offer.replyStatus === "awaiting" ? [pendingReply] : [why, pendingReply])
        : [why],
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
  const cautions: string[] = offer.replyIngestionPending ? [pendingReply] : [];
  const asked = new Set(offer.askedIds);
  const cells = input.requested.map((r) => normalizeLine(r, asked.has(r.id), q));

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
