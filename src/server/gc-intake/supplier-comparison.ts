import Decimal from "decimal.js";

/**
 * Compare supplier prices across independent counterparties — deterministically, and only when the
 * offers are genuinely like for like. Nothing here averages, normalises, converts a currency,
 * extrapolates a unit or ranks an offer that is not directly comparable, and nothing here is an
 * award: every price is a supplier statement and every result is labelled as unverified.
 *
 * "Independent" means a different sender domain. Two replies from one counterparty are that
 * counterparty, not a comparison.
 */

export interface CounterpartyOffer {
  /** The inquiry this offer came from, so the screen can point at its evidence. */
  inquiryId: string;
  /** The counterparty's sender domain, lowercased. */
  senderDomain: string;
  /** Null when the reply carried no usable price, with the reason kept beside it. */
  price: { amount: string; currency: string; basis: string; quote?: string | null; location?: string | null } | null;
  /** The exclusions the reply stated, if any. They decide comparability, not the price. */
  exclusions: string | null;
  leadWeeks: number | null;
  /** False until a human reviewed the reply; an unreviewed offer is never compared. */
  reviewed: boolean;
}

export interface ComparedOffer {
  inquiryId: string;
  senderDomain: string;
  amount: string;
  currency: string;
  basis: string;
  leadWeeks: number | null;
  /** The exact words the counterparty used, so a price is never shown without its source. */
  quote: string | null;
  /** Which stored fact the amount came from, e.g. `Body lines 4–5`. */
  location: string | null;
}

export type SupplierComparison =
  | { state: "none"; reason: string }
  | { state: "single"; senderDomain: string; reason: string }
  | { state: "incomparable"; reason: string; offers: ComparedOffer[] }
  | { state: "comparable"; currency: string; basis: string; offers: ComparedOffer[]; lowest: ComparedOffer;
      spread: string; note: string };

export const comparisonNote =
  "Supplier statements, unverified and not a commitment. No currency is converted, no unit is "
  + "inferred and nothing here is an award.";

const normalise = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

const comparableShape = (offers: ComparedOffer[]) => {
  const [first] = offers;
  return first === undefined ? { currency: "", basis: "" } : { currency: first.currency, basis: first.basis };
};

export function compareOffers(offers: CounterpartyOffer[]): SupplierComparison {
  const reviewed = offers.filter((offer) => offer.reviewed);
  if (!reviewed.length) return { state: "none", reason: "No reviewed reply carries an offer to compare." };
  const priced = reviewed.filter((offer): offer is CounterpartyOffer & { price: NonNullable<CounterpartyOffer["price"]> } =>
    offer.price !== null);
  if (!priced.length) return { state: "none", reason: "No reviewed reply states a price." };
  const domains = [...new Set(priced.map((offer) => offer.senderDomain))];
  if (domains.length === 1) {
    return { state: "single", senderDomain: domains[0]!,
      reason: "One counterparty has stated a price. A comparison needs a second, independent counterparty." };
  }

  const shown: ComparedOffer[] = priced.map((offer) => ({ inquiryId: offer.inquiryId,
    senderDomain: offer.senderDomain, amount: offer.price.amount, currency: offer.price.currency,
    basis: offer.price.basis, leadWeeks: offer.leadWeeks, quote: offer.price.quote ?? null,
    location: offer.price.location ?? null }));
  const shape = comparableShape(shown);
  const shapes = new Set(shown.map((offer) => `${offer.currency} · ${normalise(offer.basis)}`));
  if (shapes.size > 1) {
    return { state: "incomparable", offers: shown,
      reason: `The prices are not like for like: ${shown.map((offer) => `${offer.senderDomain} states `
        + `${offer.amount} ${offer.currency} ${normalise(offer.basis)}`).join("; ")}. Nothing is normalised or converted.` };
  }

  const exclusions = new Set(priced.map((offer) => normalise(offer.exclusions ?? "")).filter(Boolean));
  if (exclusions.size > 1) {
    return { state: "incomparable", offers: shown,
      reason: "The two counterparties exclude different scope, so their prices cover different work and are not "
        + "directly comparable. Ask both to quote the same exclusions, or compare the excluded scope by hand." };
  }

  const sorted = [...shown].sort((left, right) => new Decimal(left.amount).comparedTo(new Decimal(right.amount)));
  const lowest = sorted[0]!;
  const highest = sorted[sorted.length - 1]!;
  return { state: "comparable", currency: shape.currency, basis: shape.basis, offers: sorted, lowest,
    spread: new Decimal(highest.amount).minus(lowest.amount).toFixed(2), note: comparisonNote };
}
