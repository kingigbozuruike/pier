import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import type { ComparatorInput, OfferInput, QuoteInput, RequestedItem } from "../../src/server/comparison/comparator";
import { classifyChoice, compare } from "../../src/server/comparison/comparator";
import { PreviewCache } from "../../src/server/comparison/preview-cache";
import { DEFAULT_PLAN_POLICY, solveSourcingPlan } from "../../src/server/comparison/sourcing-plan";
import { ComparisonBusy, ComparisonUnavailable, compareInWorker, decodeComparison } from "../../src/server/comparison/worker";

const item = (id: string, position: number): RequestedItem => ({
  id, position, itemRef: id, description: `Synthetic ${id}`, spec: "As specified", quantity: "1", unit: "EA",
});
const wire = item("wire", 1);
const devices = item("devices", 2);
const light = item("lighting", 3);
const notApplicable = { status: "not_applicable", amount: null } as const;
const known = (amount: string) => ({ status: "known", amount }) as const;

function bid(id: string, requested: RequestedItem[], unitPrice: string, freight: string, overrides: Partial<QuoteInput> = {}): OfferInput {
  return {
    rfqId: id, rfqReference: `rfq-${id}`, rfqRevisionNo: 1, supplierName: `Supplier ${id}`, supplierId: `supplier-${id}`,
    deliveryBasis: "delivered_to_site", deliveryLocation: "Jobsite", deliveryNotes: null, scopeCurrent: true,
    askedIds: requested.map((r) => r.id), replyStatus: "received",
    quote: {
      id: `quote-${id}`, revisionNo: 1, answersCurrentRfqRevision: true, supplierQuoteRef: null,
      quoteDate: "2026-12-01", validUntil: "2026-12-31", currency: "USD", taxBasis: "exclusive", quotedTotal: null,
      leadTimeDays: 5, leadTimeTrigger: "after_order", leadTimeSource: "p. 2", paymentTerms: null, deliveryTerms: null,
      evidence: { kind: "artifact", artifactId: `evidence-${id}`, filename: "synthetic.pdf", sourceRef: "p. 1–2" },
      reviewedByName: "Synthetic reviewer", adjustments: { freight: known(freight), tax: notApplicable, fees: notApplicable, discount: notApplicable },
      lines: requested.map((r, i) => ({
        position: i + 1, description: r.description, supplierItemRef: null, quantity: r.quantity, unit: r.unit, unitPrice,
        isAlternate: false, sourceRef: `p. 1 row ${i + 1}`,
        match: { status: "matched", requestedId: r.id, conversionFactor: null, conversionEvidence: null, substitution: "none",
          substitutionDecidedBy: null, substitutionNote: null },
      })),
      ...overrides,
    },
  };
}
function runInput(offers: OfferInput[], requested = [wire, devices], needBy: string | null = null): ComparatorInput {
  return { packageName: "Synthetic", projectName: "Synthetic", asOfDate: "2026-12-14", scopeRevisionNo: 1, currency: "USD", needBy, requested, offers };
}
const wholePlan = () => [bid("wire", [wire], "90", "25"), bid("devices", [devices], "90", "25"), bid("combined", [wire, devices], "100", "10")];

describe("package-wide sourcing", () => {
  it("recognizes a definitive single-supplier choice, but not one leg of a split or a provisional suggestion", () => {
    const input = runInput(wholePlan());
    const result = compare(input);
    expect(result.summary.kind).toBe("single_comparable");
    expect(classifyChoice(result, "combined")).toBe("selected");
    expect(classifyChoice(result, "wire")).toBe("override");
    expect(classifyChoice(result, "absent")).toBeNull();

    input.offers[2]!.quote!.adjustments.freight = known("40");
    const split = compare(input);
    expect(split.sourcingPlan?.best?.supplierCount).toBe(2);
    expect(classifyChoice(split, "wire")).toBe("override");
    input.sourcingPlanPolicy = { ...DEFAULT_PLAN_POLICY, maxExpansions: 1 };
    expect(classifyChoice(compare(input), "combined")).toBe("override");
  });

  it("separates quoted lines awaiting delivery commitments from truly uncovered lines", () => {
    const needBy = "2026-12-20";
    const quoted = solveSourcingPlan(runInput(wholePlan(), [wire, devices], needBy));
    expect(quoted).toMatchObject({ status: "no_complete_plan", best: null });
    expect(quoted.notices).toContain("delivery_commitments_pending");
    expect(quoted.notices).not.toContain("coverage_gap");
    expect(quoted.coverage.every((line) => !line.eligibleRfqIds.length && line.pendingDeliveryRfqIds?.length)).toBe(true);

    const partial = solveSourcingPlan(runInput([wholePlan()[0]!], [wire, devices], needBy));
    expect(partial.notices).toEqual(expect.arrayContaining(["coverage_gap", "delivery_commitments_pending"]));
    expect(partial.coverage.find((line) => line.requestedId === devices.id)?.pendingDeliveryRfqIds).toEqual([]);
  });

  it("requires each delivery commitment to meet both the package and its sent RFQ deadline", () => {
    const offer = bid("wire", [wire], "90", "25");
    offer.needBy = "2026-12-18";
    const input = runInput([offer], [wire]);
    expect(solveSourcingPlan(input).offers[0]?.issues).toEqual(["need_by_unverified"]);

    offer.quote!.deliveryCommitment = { latestDate: "2026-12-19", sourceRef: "Written commitment" };
    expect(solveSourcingPlan({ ...input, needBy: "2026-12-20" }).offers[0]?.issues).toEqual(["after_need_by"]);
    offer.needBy = "2026-12-20";
    expect(solveSourcingPlan({ ...input, needBy: "2026-12-18" }).offers[0]?.issues).toEqual(["after_need_by"]);
    expect(solveSourcingPlan(input).offers[0]?.issues).toEqual([]);
  });

  it("explains a split which fails solely because of mismatched tax bases", () => {
    const offers = wholePlan();
    offers[0]!.quote!.adjustments.tax = known("7");
    const result = solveSourcingPlan(runInput(offers));
    expect(result.best?.landedTotal).toBe("210.00");
    expect(result.offers).toEqual(expect.arrayContaining([
      expect.objectContaining({ rfqId: "wire", decision: "not_ranked", issues: ["tax_basis_mismatch"] }),
      expect.objectContaining({ rfqId: "devices", decision: "not_ranked", issues: ["tax_basis_mismatch"] }),
    ]));
    const overlap = solveSourcingPlan(runInput([offers[0]!, bid("both", [wire, devices], "100", "10")]));
    expect(overlap.offers.find((o) => o.rfqId === "wire")?.issues).toEqual([]);
  });
  it("keeps a priced plan provisional while imported scope has unresolved exclusions", () => {
    const input = { ...runInput(wholePlan()), unacknowledgedScopeRows: [9] };
    const result = solveSourcingPlan(input);
    expect(result).toMatchObject({ status: "provisional", notices: ["unresolved_scope"], best: { landedTotal: "210.00" } });
  });

  it("recommends $210 including one $10 freight charge rather than $230 for two superficially cheaper lots", () => {
    const input = runInput(wholePlan());
    const result = solveSourcingPlan(input);
    expect(result).toMatchObject({ status: "recommended", evaluatedAt: "2026-12-14T00:00:00.000Z", search: { boundHit: false } });
    expect(result.best).toMatchObject({
      landedTotal: "210.00", supplierCount: 1,
      offers: [{ rfqId: "combined", quoteRevisionId: "quote-combined", adjustments: { freight: { amount: "10.00", counted: true } } }],
    });
    expect(result.best!.offers[0]!.assignments.map(({ requested, quoteLine }) => [requested.id, requested.quantity, requested.unit, quoteLine.sourceRef]))
      .toEqual([["wire", "1", "EA", "p. 1 row 1"], ["devices", "1", "EA", "p. 1 row 2"]]);
    expect(result.offers).toMatchObject([
      { rfqId: "combined", decision: "selected", lowestCompletePlanTotal: "210.00" },
      { rfqId: "devices", decision: "higher_plan_cost", lowestCompletePlanTotal: "230.00" },
      { rfqId: "wire", decision: "higher_plan_cost", lowestCompletePlanTotal: "230.00" },
    ]);
    const pinned = JSON.stringify(input);
    expect(solveSourcingPlan(JSON.parse(pinned))).toEqual(result);
    expect(solveSourcingPlan({ ...input, requested: [...input.requested].reverse(), offers: [...input.offers].reverse() })).toEqual(result);
    expect(JSON.stringify(input)).toBe(pinned);
  });

  it("checks a bundle and an evidenced minimum against the order actually priced", () => {
    const [wireBid, devicesBid, combined] = wholePlan();
    combined!.quote!.commercialTerms = { sourceRef: "p. 2 minimum", minimumOrderSubtotal: "201", bundleRequestedIds: [wire.id, devices.id] };
    wireBid!.quote!.commercialTerms = { sourceRef: "p. 2 bundle", bundleRequestedIds: [wire.id, devices.id] };
    const notEnough = solveSourcingPlan(runInput([wireBid!, devicesBid!, combined!]));
    expect(notEnough.offers.map((o) => o.issues)).toEqual([["below_minimum_order"], [], ["incomplete_bundle"]]);
    expect(notEnough.status).toBe("no_complete_plan");
    combined!.quote!.commercialTerms.minimumOrderSubtotal = "200";
    const enough = solveSourcingPlan(runInput([wireBid!, devicesBid!, combined!]));
    expect(enough.best?.landedTotal).toBe("210.00");
    expect(enough.best?.offers[0]?.commercialTerms?.sourceRef).toBe("p. 2 minimum");
  });

  it("leaves partial coverage visible and won't overlap two bundles even when every line has an eligible quote", () => {
    const short = bid("short", [wire], "12", "0");
    short.quote!.lines[0]!.quantity = "0.5";
    const partial = solveSourcingPlan(runInput([short, bid("second", [devices], "15", "0")]));
    expect(partial).toMatchObject({ status: "no_complete_plan", best: null, notices: ["coverage_gap"] });
    expect(partial.offers[1]).toMatchObject({ issues: ["partial"], gaps: [{ requestedId: wire.id, reason: "partial" }] });
    expect(partial.coverage.find(({ requestedId }) => requestedId === wire.id)?.eligibleRfqIds).toEqual([]);
    const overlap = solveSourcingPlan(runInput([bid("left", [wire, devices], "12", "0"), bid("right", [wire, light], "12", "0")], [wire, devices, light]));
    expect(overlap).toMatchObject({ status: "no_complete_plan", notices: ["no_exact_cover"] });
  });

  it("selects the more expensive feasible plan when an evidenced hard need-by disqualifies the cheapest", () => {
    const offers = wholePlan();
    offers.forEach((o, i) => { o.quote!.deliveryCommitment = { latestDate: i === 2 ? "2026-12-23" : "2026-12-18", sourceRef: "p. 2 confirmed delivery" }; });
    offers.push(bid("backup", [wire, devices], "126", "0", { deliveryCommitment: { latestDate: "2026-12-19", sourceRef: "p. 2 delivery" } }));
    const unrestricted = solveSourcingPlan(runInput(offers));
    expect(unrestricted.best?.landedTotal).toBe("210.00");
    expect(unrestricted.fasterAlternative).toMatchObject({ plan: { landedTotal: "230.00", supplierCount: 2 }, costPremium: "20.00" });
    const constrained = solveSourcingPlan(runInput(offers, [wire, devices], "2026-12-19"));
    expect(constrained).toMatchObject({ status: "recommended", best: { landedTotal: "230.00", supplierCount: 2, schedule: { kind: "date", value: "2026-12-18" } } });
    expect(constrained.offers.find(({ rfqId }) => rfqId === "combined")?.issues).toEqual(["after_need_by"]);
    delete offers[2]!.quote!.deliveryCommitment;
    const unknown = solveSourcingPlan(runInput(offers, [wire, devices], "2026-12-19"));
    expect(unknown.status).toBe("provisional");
    expect(unknown.offers.find(({ rfqId }) => rfqId === "combined")?.issues).toEqual(["need_by_unverified"]);
  });

  it("doesn't claim an optimum if the deterministic search stops early", () => {
    const input = runInput(wholePlan());
    const result = solveSourcingPlan(input, { ...DEFAULT_PLAN_POLICY, maxExpansions: 1 });
    expect(result).toMatchObject({
      status: "provisional", best: { landedTotal: "210.00" }, notices: expect.arrayContaining(["search_bound"]),
      search: { expansions: 1, boundHit: true }, policy: { maxExpansions: 1 },
    });
    expect(result.notices).not.toContain("thin_evidence");
    expect(result.offers.filter(({ rfqId }) => rfqId !== "combined").every(({ decision }) => decision === "not_ranked")).toBe(true);
    expect(result.offers.filter(({ rfqId }) => rfqId !== "combined")).toMatchObject([
      { rfqId: "devices", issues: ["search_limit_hit"], lowestCompletePlanTotal: null },
      { rfqId: "wire", issues: ["search_limit_hit"], lowestCompletePlanTotal: null },
    ]);
    expect(solveSourcingPlan(input, { ...DEFAULT_PLAN_POLICY, maxExpansions: 3 }).search).toEqual({ expansions: 3, boundHit: false });
  });

  it("doesn't rank incompatible tax bases or schedules as definitive", () => {
    const one = bid("one", [wire], "100", "0");
    const two = bid("two", [wire], "110", "0", { taxBasis: "inclusive", leadTimeTrigger: "after_payment" });
    const input = runInput([one, two], [wire]);
    expect(solveSourcingPlan(input)).toMatchObject({ status: "provisional", best: null, notices: ["mixed_cost_basis"] });
    two.quote!.taxBasis = "exclusive";
    expect(solveSourcingPlan(input)).toMatchObject({ status: "provisional", best: { landedTotal: "100.00" }, notices: ["incomparable_schedule"] });
    two.deliveryLocation = "Another jobsite";
    input.packageDelivery = one;
    expect(solveSourcingPlan(input).offers[1]?.issues).toEqual(["incompatible_delivery"]);
  });

  it("uses the stable offer ID for a cost tie and counts a supplier with two awarded RFQs only once", () => {
    const [one, two, both] = wholePlan();
    two!.supplierId = one!.supplierId;
    const shared = solveSourcingPlan(runInput([one!, two!]));
    expect(shared.best).toMatchObject({ landedTotal: "230.00", supplierCount: 1 });
    both!.quote!.adjustments.freight = known("30");
    const tied = solveSourcingPlan(runInput([one!, two!, both!]));
    expect(tied.best?.offers.map(({ rfqId }) => rfqId)).toEqual(["combined"]);
    expect(tied.offers[1]?.decision).toBe("equal_cost_alternative");
  });
});

it.each([[10, 10, 3, "22725.00"], [12, 8, 4, "16560.00"]])(
  "finds the independent optimum for %i lots with %i rows per lot and %i vendors", (lotCount, rows, vendors, expected) => {
    const lots = Array.from({ length: lotCount }, (_, i) => Array.from({ length: rows }, (_, j) => ({
      ...item(`cat${i}-${j}`, i * rows + j + 1), quantity: String(10 + j),
    })));
    const bidsByLot = lots.map((lines, i) => Array.from({ length: vendors }, (_, j) =>
      bid(`cat${i}-v${j}`, lines, String(20 - 3 * j + ((i * 7 + j * 5) % 4)), String(15 + 5 * j))));
    const oracle = bidsByLot.reduce((sum, bids) => sum + Math.min(...bids.map(({ quote }) =>
      quote!.lines.reduce((subtotal, line) => subtotal + Number(line.quantity) * Number(line.unitPrice), 0) +
      Number(quote!.adjustments.freight.amount))), 0).toFixed(2);
    const started = performance.now();
    const result = solveSourcingPlan(runInput(bidsByLot.flat(), lots.flat()));
    console.info(`QA scale: ${lotCount}×${vendors}, ${lotCount * rows} rows; solver ${(performance.now() - started).toFixed(2)} ms; ${result.search.expansions} expansions; bound hit: ${result.search.boundHit}; optimum ${oracle}`);
    expect(oracle).toBe(expected);
    expect(result).toMatchObject({ status: "recommended", notices: [], best: { landedTotal: oracle }, search: { boundHit: false } });
  },
);

it("finds the least expensive way to achieve the fastest schedule across independent lots", () => {
  const result = solveSourcingPlan(runInput([
    bid("wire-cheap", [wire], "90", "0", { leadTimeDays: 10 }),
    bid("wire-fast", [wire], "100", "0", { leadTimeDays: 3 }),
    bid("devices-still-fast", [devices], "100", "0", { leadTimeDays: 3 }),
    bid("devices-fastest", [devices], "150", "0", { leadTimeDays: 1 }),
  ]));
  expect(result.best?.landedTotal).toBe("190.00");
  expect(result.fasterAlternative).toMatchObject({ plan: { landedTotal: "200.00", schedule: { value: 3 } }, costPremium: "10.00" });
});

it("ranks a whole-package bid against 10 independent lots with three vendors each", () => {
  const lots = Array.from({ length: 10 }, (_, i) =>
    Array.from({ length: 10 }, (_, j) => item(`whole-${i}-${j}`, i * 10 + j + 1)));
  const requested = lots.flat();
  const partial = lots.flatMap((lot, i) => Array.from({ length: 3 }, (_, j) =>
    bid(`lot-${i}-${j}`, lot, String(10 + j), "5")));
  const whole = bid("whole", requested, "10", "60", { leadTimeDays: 3 });
  const result = solveSourcingPlan(runInput([...partial, whole], requested));
  expect(result).toMatchObject({
    status: "recommended", notices: [], best: { landedTotal: "1050.00", supplierCount: 10 },
    fasterAlternative: { plan: { landedTotal: "1060.00", supplierCount: 1 }, costPremium: "10.00" },
    search: { expansions: 31, boundHit: false },
  });
  expect(result.offers.find((o) => o.rfqId === "lot-0-2")?.lowestCompletePlanTotal).toBe("1070.00");
  expect(result.offers.find((o) => o.rfqId === "whole")?.decision).toBe("higher_plan_cost");

  whole.quote!.adjustments.freight = known("40");
  const combinedWins = solveSourcingPlan(runInput([...partial, whole], requested));
  expect(combinedWins).toMatchObject({ status: "recommended", best: { landedTotal: "1040.00", offers: [{ rfqId: "whole" }] } });

  const incompleteLots = solveSourcingPlan(runInput([...partial.slice(3), whole], requested));
  expect(incompleteLots.best?.landedTotal).toBe("1040.00");
  expect(incompleteLots.offers.find((o) => o.rfqId === "lot-1-0")?.lowestCompletePlanTotal).toBeNull();
});

it("explains unranked offers when overlapping bundles exhaust the default search budget", () => {
  const lots = Array.from({ length: 10 }, (_, i) => item(`chain-${i}`, i + 1));
  const singles = lots.flatMap((line, i) => Array.from({ length: 3 }, (_, j) =>
    bid(`single-${i}-${j}`, [line], String(10 + j), "0")));
  const bundles = lots.slice(1).map((line, i) => bid(`pair-${i}`, [lots[i]!, line], "15", "0"));
  const result = solveSourcingPlan(runInput([...singles, ...bundles], lots));
  expect(result).toMatchObject({
    status: "provisional", notices: ["search_bound"],
    search: { expansions: DEFAULT_PLAN_POLICY.maxExpansions, boundHit: true },
  });
  const unranked = result.offers.filter((o) => o.decision === "not_ranked");
  expect(unranked.some((o) => o.lowestCompletePlanTotal === null)).toBe(true);
  expect(unranked.every((o) => o.issues.includes("search_limit_hit"))).toBe(true);
});

function largeOverlappingComparison() {
  const requested = Array.from({ length: 40 }, (_, i) => item(`worker-${i}`, i + 1));
  const singles = requested.flatMap((line, i) => Array.from({ length: 4 }, (_, j) =>
    bid(`worker-single-${i}-${j}`, [line], String(10 + j), "0")));
  const bundles = requested.slice(1).flatMap((line, i) => Array.from({ length: 2 }, (_, j) =>
    bid(`worker-pair-${i}-${j}`, [requested[i]!, line], String(9 + j), "0")));
  const whole = bid("worker-whole", requested, "12", "0");
  return runInput([...singles, ...bundles, whole], requested);
}

it("keeps the event loop responsive during a cold overlapping comparison", async () => {
  const input = largeOverlappingComparison();
  let finished = false;
  const started = performance.now();
  const result = compareInWorker("tenant-a", input).then(decodeComparison).finally(() => { finished = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const delay = performance.now() - started;
  const finishedBeforeTimer = finished;
  const solved = await result;
  expect(finishedBeforeTimer).toBe(false);
  expect(delay).toBeLessThan(200);
  expect(solved.sourcingPlan).toMatchObject({ status: "provisional", search: { boundHit: true } });
  expect(solved).toEqual(compare(input));
});

it("reports worker failure without returning a partial comparison", async () => {
  await expect(compareInWorker("tenant-a", runInput([], [wire, wire]))).rejects.toMatchObject({
    constructor: ComparisonUnavailable, message: "The comparison could not be completed. Reload to try again.",
  });
});

it("keeps an org burst from taking the second worker and rejects excess work as busy", async () => {
  const input = runInput(wholePlan());
  const active = compareInWorker("tenant-a", largeOverlappingComparison());
  const waiting = compareInWorker("tenant-a", input);
  const rejected = expect(compareInWorker("tenant-a", input)).rejects.toBeInstanceOf(ComparisonBusy);
  const secondTenant = compareInWorker("tenant-b", input);
  const order: string[] = [];
  await Promise.all([
    rejected, active,
    waiting.then(() => order.push("tenant-a queued")),
    secondTenant.then(() => order.push("tenant-b")),
  ]);
  expect(order).toEqual(["tenant-b", "tenant-a queued"]);
});

it("reports a queued comparison as busy after three seconds rather than a worker failure", async () => {
  const input = runInput(wholePlan());
  vi.useFakeTimers();
  const active = compareInWorker("tenant-a", input);
  try {
    const waiting = expect(compareInWorker("tenant-a", input)).rejects.toBeInstanceOf(ComparisonBusy);
    vi.advanceTimersByTime(3_000);
    await waiting;
  } finally {
    vi.useRealTimers();
    await active;
  }
});

it("charges the packed backing bytes, evicts least recently used previews and rejects oversize entries", () => {
  const cache = new PreviewCache(2_000);
  const packed = new Uint8Array(400);
  const time = "2026-12-14T11:00:00.000Z";
  const first = cache.set("first", time, packed, 0);
  cache.set("second", time, packed, 0);
  expect(cache.get("first", 1)).toBe(first);
  expect(cache.set("too-large", time, new Uint8Array(2_000).subarray(0, 1), 2)).toBeUndefined();
  expect(cache.get("second", 3)).toBeDefined();
  cache.get("first", 4);
  expect(cache.set("third", time, packed, 5)).toBeDefined();
  expect(cache.get("second", 6)).toBeUndefined();
  expect(cache.get("first", 6)).toBe(first);
  expect(cache.get("first", 15 * 60_000)).toBeUndefined();
});

describe("package quote eligibility", () => {
  it("rejects an ineligible spec, an invalid conversion, an expired bid, and a foreign currency", () => {
    const spec = bid("spec", [wire], "1", "0");
    spec.quote!.lines[0]!.match!.substitution = "rejected";
    const conversion = bid("conversion", [wire], "1", "0");
    Object.assign(conversion.quote!.lines[0]!, { unit: "PACK" });
    Object.assign(conversion.quote!.lines[0]!.match!, { conversionFactor: "nan", conversionEvidence: "p. 1" });
    const expired = bid("expired", [wire], "1", "0", { validUntil: "2026-12-13" });
    const foreign = bid("foreign", [wire], "1", "0", { currency: "EUR" });
    const good = bid("good", [wire], "12", "0", { validUntil: "2026-12-14" });
    const result = solveSourcingPlan(runInput([spec, conversion, expired, foreign, good], [wire]));
    expect(result.offers.map((o) => o.issues)).toEqual([["invalid_conversion"], ["expired"], ["currency_mismatch"], [], ["substitution_rejected"]]);
    expect(result.best?.landedTotal).toBe("12.00");
  });

  it("accepts evidenced conversion and substitution and uses currency rounding without inventing a date", () => {
    const offer = bid("converted", [wire], "1.005", "0.005");
    Object.assign(offer.quote!.lines[0]!, { unit: "PACK", quantity: "0.5", unitPrice: "2.01" });
    Object.assign(offer.quote!.lines[0]!.match!, {
      conversionFactor: "2", conversionEvidence: "p. 1 pack size", substitution: "approved", substitutionDecidedBy: "Synthetic approver",
    });
    const result = solveSourcingPlan(runInput([offer], [wire]));
    expect(result.best).toMatchObject({ landedTotal: "1.02", schedule: { kind: "lead_time", value: 5, trigger: "after_order" } });
    expect(result.best!.offers[0]!.assignments[0]!.quoteLine).toMatchObject({
      normalizedQuantity: "1", amount: "1.01", conversion: { evidence: "p. 1 pack size" }, substitution: { decidedBy: "Synthetic approver" },
    });
  });

  it("distinguishes explicitly zero freight, unknown freight, unexplained totals and unsupported terms", () => {
    const unspecified = bid("missing", [wire], "2", "0");
    unspecified.quote!.adjustments.freight = { status: "unknown", amount: null };
    const unexplained = bid("total", [wire], "5", "0", { quotedTotal: "4" });
    unexplained.quote!.lines[0]!.quotedLineTotal = "4";
    const unsupported = bid("unsupported", [wire], "1", "0", { deliveryTerms: "Freight subject to final carrier invoice" });
    const result = solveSourcingPlan(runInput([unspecified, unexplained, unsupported, bid("zero", [wire], "5", "0")], [wire]));
    expect(result).toMatchObject({ status: "provisional", notices: expect.arrayContaining(["unresolved_quote"]), best: { landedTotal: "5.00" } });
    expect(result.offers.map((o) => o.issues)).toEqual([["unknown_freight"], ["unexplained_line_total", "unexplained_quote_total"], ["unsupported_terms"], []]);
    expect(result.best!.offers[0]!.adjustments.freight).toMatchObject({ status: "known", amount: "0.00" });
  });
});

it("reports solver timing and bound for 100 synthetic rows across five lots, with 2–4 suppliers per lot", () => {
  const categories = ["wire", "lighting", "devices", "conduit", "supports"];
  const lots = categories.map((category, i) => Array.from({ length: 20 }, (_, j) => item(`${category}-${j}`, i * 20 + j + 1)));
  const bidders = [2, 3, 4, 3, 2];
  const offers = lots.flatMap((lines, i) => Array.from({ length: bidders[i]! }, (_, j) => bid(`${categories[i]}-${j}`, lines, String(10 + j), "15")));
  const input = runInput(offers, lots.flat());
  const started = performance.now();
  const result = solveSourcingPlan(input);
  const elapsed = performance.now() - started;
  console.info(`Scale fixture: ${input.requested.length} rows, ${lots.length} lots, ${bidders.join("/")} vendors per lot; solver ${elapsed.toFixed(2)} ms; ${result.search.expansions} expansions; bound hit: ${result.search.boundHit}`);
  expect(result).toMatchObject({ status: "recommended", best: { landedTotal: "1075.00", supplierCount: 5 }, search: { boundHit: false } });
  expect(result.best!.offers.flatMap(({ assignments }) => assignments)).toHaveLength(100);
});
