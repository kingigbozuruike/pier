import { describe, expect, it } from "vitest";
import { evaluateLotEvidence } from "../../src/server/sourcing/evidence";

describe("automatic sourcing evidence", () => {
  const lots = [{ lotId: "multi-line", lineIds: ["one", "two"] }, { lotId: "single-line", lineIds: ["three"] }];
  const offers = [
    { rfqId: "a", supplierId: "supplier-a" },
    { rfqId: "a2", supplierId: "supplier-a" },
    { rfqId: "b", supplierId: "supplier-b" },
    { rfqId: "c", supplierId: "supplier-c" },
  ];
  const coverage = (one: string[], two: string[], three: string[]) => [
    { requestedId: "one", eligibleRfqIds: one },
    { requestedId: "two", eligibleRfqIds: two },
    { requestedId: "three", eligibleRfqIds: three },
  ];

  it("counts only distinct suppliers with one eligible offer covering the entire lot", () => {
    expect(evaluateLotEvidence(lots, offers, coverage(["a", "a2", "b"], ["a", "a2", "c"], ["b", "c"]))).toEqual({
      sufficient: false,
      lotEvidence: [{ lotId: "multi-line", comparableOffers: 1 }, { lotId: "single-line", comparableOffers: 2 }],
    });
    const full = coverage(["a", "b"], ["a", "b"], ["b", "c"]);
    expect(evaluateLotEvidence(lots, offers, full).sufficient).toBe(true);
    expect(evaluateLotEvidence(lots, offers, full, 3).sufficient).toBe(false);
  });

  it("does not treat absent lots, empty lots, or unrecognized offer pins as evidence", () => {
    expect(evaluateLotEvidence([], offers, []).sufficient).toBe(false);
    expect(evaluateLotEvidence([{ lotId: "empty", lineIds: [] }], offers, []).lotEvidence).toEqual([{ lotId: "empty", comparableOffers: 0 }]);
    expect(evaluateLotEvidence(lots, offers, coverage(["a", "foreign"], ["a", "foreign"], ["foreign"])).sufficient).toBe(false);
  });
});
