import type { ComparatorInput } from "../comparison/comparator";
import type { SourcingPlanResult } from "../comparison/sourcing-plan";

export const MIN_COMPARABLE_OFFERS_PER_LOT = 2;

export type LotScope = { lotId: string; lineIds: string[] };
export type LotEvidence = { lotId: string; comparableOffers: number };

export function evaluateLotEvidence(
  lots: readonly LotScope[],
  offers: readonly Pick<ComparatorInput["offers"][number], "rfqId" | "supplierId">[],
  coverage: readonly SourcingPlanResult["coverage"][number][],
  minimum = MIN_COMPARABLE_OFFERS_PER_LOT,
) {
  const suppliersByRfq = new Map(offers.map(({ rfqId, supplierId }) => [rfqId, supplierId]));
  const eligibleByLine = new Map(coverage.map(({ requestedId, eligibleRfqIds }) => [requestedId, new Set(eligibleRfqIds)]));
  const lotEvidence: LotEvidence[] = lots.map(({ lotId, lineIds }) => {
    const suppliers = new Set<string>();
    const [first, ...rest] = lineIds;
    for (const rfqId of (first ? eligibleByLine.get(first) : undefined) ?? []) {
      const supplierId = suppliersByRfq.get(rfqId);
      if (supplierId && rest.every((id) => eligibleByLine.get(id)?.has(rfqId))) suppliers.add(supplierId);
    }
    return { lotId, comparableOffers: suppliers.size };
  });
  return {
    lotEvidence,
    sufficient: lotEvidence.length > 0 && lotEvidence.every(({ comparableOffers }) => comparableOffers >= minimum),
  };
}
