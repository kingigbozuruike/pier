import type { ComparatorInput, LineCell, OfferInput, OfferResult, RequestedItem } from "../comparison/comparator";
import { isCalendarDate } from "../dates";
import { compareDecimals, decimalsEqual, isPlainDecimal, isPositive, roundMoney } from "../money";
import { CURRENCIES } from "../packages/options";
import { evaluateOffer } from "./normalization";
import { ADJUSTMENTS } from "./options";

export type QuoteIssue =
  | "no_reviewed_quote" | "withdrawn" | "stale_revision" | "currency_mismatch" | "expired" | "invalid_dates"
  | "unsupported_terms" | "incompatible_delivery" | "invalid_price" | "invalid_scope" | "unexplained_line_total"
  | "unexplained_quote_total" | "unknown_freight" | "unknown_adjustments" | "unknown_tax"
  | "below_minimum_order" | "incomplete_bundle" | "need_by_unverified" | "after_need_by"
  | Exclude<LineCell["state"], "covered" | "not_asked">;

export type OfferSchedule =
  | { kind: "date"; value: string; sourceRef: string }
  | { kind: "lead_time"; value: number; trigger: "after_order" | "after_approved_submittals" | "after_payment"; sourceRef: string };

export interface NormalizedOffer {
  evaluation: OfferResult & { landedTotal: string };
  requested: RequestedItem[];
  basis: string;
  schedule: OfferSchedule | null;
}

const flat = (value: string | null) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
export function deliveryKey(offer: Pick<OfferInput, "deliveryBasis" | "deliveryLocation" | "deliveryNotes">): string {
  return JSON.stringify([offer.deliveryBasis, flat(offer.deliveryLocation), flat(offer.deliveryNotes)]);
}

export function costBasisKey(delivery: string, tax: OfferResult["taxTreatment"]): string {
  return JSON.stringify([delivery, tax]);
}

/** A quote is one awardable offer. Its fixed amounts cannot be allocated to a subset without separately accepted terms. */
export function validatePackageOffer(
  input: ComparatorInput,
  offer: OfferInput,
  scope: ReadonlyMap<string, RequestedItem>,
): { normalized: NormalizedOffer | null; issues: QuoteIssue[]; gaps: { requestedId: string; reason: QuoteIssue }[] } {
  const q = offer.quote;
  const excluded = (...issues: QuoteIssue[]) => ({ normalized: null, issues, gaps: [] });
  if (offer.replyStatus === "declined" || offer.replyStatus === "no_bid") return excluded("withdrawn");
  if (!q) return excluded("no_reviewed_quote");
  if (!offer.scopeCurrent || !q.answersCurrentRfqRevision) return excluded("stale_revision");
  if (!q.currency || !CURRENCIES.some((c) => c === q.currency) || input.currency !== q.currency) return excluded("currency_mismatch");
  const date = (d: string | null) => d === null || isCalendarDate(d);
  const rfqNeedBy = offer.needBy ?? null;
  if (!isCalendarDate(input.asOfDate) || !date(input.needBy) || !date(rfqNeedBy) || !date(q.validUntil) || !date(q.quoteDate) ||
      (q.quoteDate && (q.quoteDate > input.asOfDate || (q.validUntil && q.validUntil < q.quoteDate)))) return excluded("invalid_dates");
  if (q.validUntil && q.validUntil < input.asOfDate) return excluded("expired");

  const terms = q.commercialTerms;
  const unsupportedTerms = Boolean(terms?.unsupported?.length || (terms && !terms.sourceRef.trim()) ||
    (!terms && (q.paymentTerms?.trim() || q.deliveryTerms?.trim())));
  if (offer.deliveryBasis === "other") return excluded("unsupported_terms");
  const delivery = deliveryKey(offer);
  if (input.packageDelivery && delivery !== deliveryKey(input.packageDelivery)) return excluded("incompatible_delivery");

  const asked = new Set(offer.askedIds);
  if (asked.size === 0 || [...asked].some((id) => !scope.has(id))) return excluded("invalid_scope");
  const primary = q.lines.filter((line) => !line.isAlternate);
  // Unmatched non-alternate lines may be obligatory or change the total; do not silently discard them.
  if (primary.some((l) => !l.match?.requestedId || !asked.has(l.match.requestedId) || l.match.status === "unmatched")) {
    return excluded("unsupported_terms");
  }
  const validAmount = (v: string | null | undefined) => v == null || isPlainDecimal(v);
  if (!validAmount(q.quotedTotal) || q.lines.some((l) => !isPlainDecimal(l.quantity) || !isPositive(l.quantity) ||
    !isPlainDecimal(l.unitPrice) || !validAmount(l.quotedLineTotal)) ||
    ADJUSTMENTS.some((k) => {
      const a = q.adjustments[k];
      return a.status === "known" ? a.amount === null || !validAmount(a.amount) : a.amount !== null;
    })) return excluded("invalid_price");

  const requested = [...asked].map((id) => scope.get(id)!).sort((a, b) => a.position - b.position);
  if (requested.some((r) => !isPlainDecimal(r.quantity) || !isPositive(r.quantity) || !r.unit.trim()) ||
      q.lines.some((l) => !l.unit.trim())) return excluded("invalid_scope");
  const evaluation = evaluateOffer({ ...input, requested }, offer);
  const gaps = evaluation.cells.flatMap(({ state, requestedId }) =>
    state === "covered" || state === "not_asked" ? [] : [{ requestedId, reason: state }]);
  if (gaps.length) return { ...excluded(...new Set(gaps.map(({ reason }) => reason))), gaps };

  const issues: QuoteIssue[] = [];
  if (unsupportedTerms) issues.push("unsupported_terms");
  if (q.adjustments.freight.status === "unknown") issues.push("unknown_freight");
  if (ADJUSTMENTS.some((key) => key !== "freight" && q.adjustments[key].status === "unknown" &&
    !(key === "tax" && q.taxBasis === "inclusive"))) issues.push("unknown_adjustments");
  if (q.taxBasis === "unknown") issues.push("unknown_tax");
  for (const cell of evaluation.cells) {
    const line = primary.find((l) => l.match?.requestedId === cell.requestedId)!;
    if (line.quotedLineTotal != null && !decimalsEqual(roundMoney(line.quotedLineTotal, q.currency), cell.amount!)) {
      issues.push("unexplained_line_total");
      break;
    }
  }
  if (evaluation.landedTotal !== null && (compareDecimals(evaluation.landedTotal, "0") < 0 ||
    (q.quotedTotal !== null && !decimalsEqual(roundMoney(q.quotedTotal, q.currency), evaluation.landedTotal)))) {
    issues.push("unexplained_quote_total");
  }
  const minimum = terms?.minimumOrderSubtotal;
  if (minimum !== undefined) {
    if (!isPlainDecimal(minimum)) issues.push("unsupported_terms");
    else if (compareDecimals(evaluation.coveredSubtotal!, minimum) < 0) issues.push("below_minimum_order");
  }
  if (terms?.bundleRequestedIds?.some((id) => !asked.has(id))) issues.push("incomplete_bundle");

  let schedule: OfferSchedule | null = null;
  const commitment = q.deliveryCommitment;
  if (commitment && commitment.sourceRef.trim() && isCalendarDate(commitment.latestDate) && commitment.latestDate >= input.asOfDate) {
    schedule = { kind: "date", value: commitment.latestDate, sourceRef: commitment.sourceRef };
  } else if (q.leadTimeDays !== null && Number.isSafeInteger(q.leadTimeDays) && q.leadTimeDays >= 0 && q.leadTimeSource?.trim() &&
    q.leadTimeTrigger !== "unknown" && q.leadTimeTrigger !== "other") {
    schedule = { kind: "lead_time", value: q.leadTimeDays, trigger: q.leadTimeTrigger, sourceRef: q.leadTimeSource };
  }
  if (input.needBy || rfqNeedBy) {
    if (schedule?.kind !== "date") issues.push("need_by_unverified");
    else if ((input.needBy && schedule.value > input.needBy) || (rfqNeedBy && schedule.value > rfqNeedBy)) issues.push("after_need_by");
  }
  if (issues.length || evaluation.landedTotal === null) return excluded(...issues);
  return { normalized: { evaluation: { ...evaluation, landedTotal: evaluation.landedTotal }, requested, basis: costBasisKey(delivery, evaluation.taxTreatment), schedule }, issues: [], gaps: [] };
}
