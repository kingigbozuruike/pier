import type { ComparatorInput } from "../comparison/comparator";
import type { SourcingPlanResult } from "../comparison/sourcing-plan";

export const MIN_COMPARABLE_OFFERS_PER_LOT = 2;

export type LotScope = { lotId: string; lineIds: string[] };
export type LotEvidence = { lotId: string; comparableOffers: number };
type EvidenceOffer = Pick<ComparatorInput["offers"][number], "rfqId" | "supplierId"> & { costBasis: string };

export function evaluateLotEvidence(
  lots: readonly LotScope[],
  offers: readonly EvidenceOffer[],
  coverage: readonly SourcingPlanResult["coverage"][number][],
  minimum = MIN_COMPARABLE_OFFERS_PER_LOT,
) {
  const offersByRfq = new Map(offers.map((offer) => [offer.rfqId, offer]));
  const eligibleByLine = new Map(coverage.map(({ requestedId, eligibleRfqIds }) => [requestedId, new Set(eligibleRfqIds)]));
  const lotEvidence: LotEvidence[] = lots.map(({ lotId, lineIds }) => {
    const suppliersByBasis = new Map<string, Set<string>>();
    const [first, ...rest] = lineIds;
    for (const rfqId of (first ? eligibleByLine.get(first) : undefined) ?? []) {
      const offer = offersByRfq.get(rfqId);
      if (!offer?.supplierId || !rest.every((id) => eligibleByLine.get(id)?.has(rfqId))) continue;
      const suppliers = suppliersByBasis.get(offer.costBasis) ?? new Set<string>();
      suppliers.add(offer.supplierId);
      suppliersByBasis.set(offer.costBasis, suppliers);
    }
    return { lotId, comparableOffers: Math.max(0, ...Array.from(suppliersByBasis.values(), (suppliers) => suppliers.size)) };
  });
  return {
    lotEvidence,
    sufficient: lotEvidence.length > 0 && lotEvidence.every(({ comparableOffers }) => comparableOffers >= minimum),
  };
}
