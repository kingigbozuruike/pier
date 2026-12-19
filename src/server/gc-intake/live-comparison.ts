import { compareOffers, type CounterpartyIdentity, type CounterpartyOffer, type SupplierComparison } from "./supplier-comparison";
import type { LiveCounterparty } from "./gmail-live-test";

/** The facts a reviewed live reply may carry, as stored in its register. */
interface Fact {
  field: string;
  state: string;
  evidence: { value?: string | number; quote?: string; source?: { location?: string } }[];
}

interface ReviewedInquiry {
  id: string;
  /** The approved directory contact the inquiry was addressed to; null on an older unpinned row. */
  counterparty: LiveCounterparty | null;
  /** The address the inquiry went to, kept so an unpinned row can still be named. */
  recipient: string;
  reviewed: boolean;
  facts: Fact[];
}

/**
 * A price fact counts only as a cited value a human accepted: the interpreter records a cited reply
 * value `unresolved` and the review step makes it `provisional`, so both count; `uncertain` and
 * `unknown` mean the text was ambiguous, which is not a price to compare.
 */
const claimed = (facts: Fact[], field: string) => {
  const fact = facts.find((item) => item.field === field);
  if (!fact || (fact.state !== "unresolved" && fact.state !== "provisional")) return null;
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

/**
 * The identity of the counterparty that stated an offer. It is the directory contact the inquiry
 * was approved for — never the sender's mail domain. A row recorded before contacts were pinned
 * keeps its address but is marked unapproved, so it cannot silently join a like-for-like set.
 */
export function counterpartyOf(inquiry: Pick<ReviewedInquiry, "id" | "counterparty" | "recipient">): CounterpartyIdentity {
  if (inquiry.counterparty) {
    return { id: inquiry.counterparty.id, company: inquiry.counterparty.company, trade: inquiry.counterparty.trade,
      address: inquiry.counterparty.address, approved: true };
  }
  return { id: `unlisted:${inquiry.recipient.trim().toLowerCase()}`, company: "Not an approved directory contact",
    trade: "unlisted", address: inquiry.recipient, approved: false };
}

/**
 * Build the offers one package's inquiries can be compared on. A reply that has not been reviewed
 * contributes nothing, and a reply without a stated price or basis contributes no price.
 */
export function offersForPackage(inquiries: ReviewedInquiry[]): CounterpartyOffer[] {
  return inquiries.map((inquiry) => {
    const amount = claimed(inquiry.facts, "unit_price");
    const currency = claimed(inquiry.facts, "price_currency");
    const basis = claimed(inquiry.facts, "price_basis");
    const lead = claimedAny(inquiry.facts, "lead_weeks");
    return {
      inquiryId: inquiry.id,
      counterparty: counterpartyOf(inquiry),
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
