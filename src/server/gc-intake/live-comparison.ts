import { compareOffers, type CounterpartyOffer, type SupplierComparison } from "./supplier-comparison";

/** The facts a reviewed live reply may carry, as stored in its register. */
interface Fact {
  field: string;
  state: string;
  evidence: { value?: string | number; quote?: string; source?: { location?: string } }[];
}

interface ReviewedInquiry {
  id: string;
  recipient: string;
  reviewed: boolean;
  facts: Fact[];
}

/**
 * A price fact counts only when a human reviewed a cited value: the interpreter marks a cited reply
 * value `unresolved` (it becomes `provisional` only once decided), and `uncertain` or `unknown` mean
 * the text was ambiguous, which is not a price to compare.
 */
const claimed = (facts: Fact[], field: string) => {
  const fact = facts.find((item) => item.field === field);
  if (!fact || fact.state !== "unresolved") return null;
  const value = fact.evidence[0]?.value;
  return value === undefined ? null : String(value).trim() || null;
};

const claimedAny = (facts: Fact[], field: string) => {
  const fact = facts.find((item) => item.field === field);
  if (!fact || fact.state === "unknown" || fact.state === "conflicting") return null;
  const value = fact.evidence[0]?.value;
  return value === undefined ? null : String(value).trim() || null;
};

const cited = (facts: Fact[], field: string) => {
  const fact = facts.find((item) => item.field === field);
  const evidence = fact?.evidence[0];
  if (!fact || fact.state === "unknown" || fact.state === "conflicting" || !evidence) return {};
  return { quote: evidence.quote ?? null, location: evidence.source?.location ?? null };
};

const domainOf = (address: string) => address.trim().toLowerCase().split("@")[1] ?? address.trim().toLowerCase();

/**
 * Build the offers one package's inquiries can be compared on. The counterparty is the address Pier
 * sent to, because that is who the price came from; a reply that has not been reviewed contributes
 * nothing, and a reply without a stated price or basis contributes no price.
 */
export function offersForPackage(inquiries: ReviewedInquiry[]): CounterpartyOffer[] {
  return inquiries.map((inquiry) => {
    const amount = claimed(inquiry.facts, "unit_price");
    const currency = claimed(inquiry.facts, "price_currency");
    const basis = claimed(inquiry.facts, "price_basis");
    const lead = claimedAny(inquiry.facts, "lead_weeks");
    return {
      inquiryId: inquiry.id,
      senderDomain: domainOf(inquiry.recipient),
      price: amount && currency && basis ? { amount, currency, basis, ...cited(inquiry.facts, "unit_price") } : null,
      exclusions: claimedAny(inquiry.facts, "exclusions"),
      leadWeeks: lead && /^\d{1,3}$/.test(lead) ? Number(lead) : null,
      reviewed: inquiry.reviewed,
    };
  });
}

/** One package's comparison, deterministic over stored facts. */
export function comparePackage(inquiries: ReviewedInquiry[]): SupplierComparison {
  return compareOffers(offersForPackage(inquiries));
}
