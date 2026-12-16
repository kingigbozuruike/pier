import { describe, expect, it } from "vitest";
import { classifyChoice, compare, type ComparatorInput, type OfferInput, type QuoteInput, type QuoteLineInput } from "../../src/server/comparison/comparator";

/** Everything here is invented. One requested item: 10 EA of a synthetic anchor bolt. */
const requested = [{ id: "bolt", position: 1, itemRef: "A-1", description: "Anchor bolt", spec: null, quantity: "10", unit: "EA" }];

const line = (patch: Omit<Partial<QuoteLineInput>, "match"> & { match?: Partial<NonNullable<QuoteLineInput["match"]>> | null } = {}): QuoteLineInput => {
  const { match, ...rest } = patch;
  return {
    position: 1,
    description: "Anchor bolt",
    supplierItemRef: null,
    quantity: "10",
    unit: "EA",
    unitPrice: "2.00",
    isAlternate: false,
    sourceRef: "page 1",
    ...rest,
    match:
      match === null
        ? null
        : { status: "matched", requestedId: "bolt", conversionFactor: null, conversionEvidence: null, substitution: "none", substitutionDecidedBy: null, substitutionNote: null, ...match },
  };
};

const quote = (patch: Partial<QuoteInput> = {}): QuoteInput => ({
  id: "q",
  revisionNo: 1,
  answersCurrentRfqRevision: true,
  supplierQuoteRef: null,
  quoteDate: null,
  validUntil: "2027-01-31",
  currency: "USD",
  taxBasis: "exclusive",
  adjustments: {
    freight: { status: "known", amount: "5.00" },
    tax: { status: "known", amount: "2.00" },
    fees: { status: "not_applicable", amount: null },
    discount: { status: "known", amount: "1.00" },
  },
  quotedTotal: null,
  leadTimeDays: 14,
  leadTimeTrigger: "after_order",
  leadTimeSource: "page 1",
  paymentTerms: null,
  deliveryTerms: null,
  evidence: { kind: "human_entry", artifactId: null, filename: null, sourceRef: "synthetic" },
  reviewedByName: "Avery Chen",
  lines: [line()],
  ...patch,
});

const offer = (name: string, q: Partial<QuoteInput> | null = {}, patch: Partial<OfferInput> = {}): OfferInput => ({
  rfqId: name,
  rfqReference: `RFQ-${name}`,
  rfqRevisionNo: 1,
  supplierName: name,
  deliveryBasis: "delivered_to_site",
  deliveryLocation: "Gate 2",
  deliveryNotes: null,
  scopeCurrent: true,
  askedIds: ["bolt"],
  replyStatus: q ? "received" : "awaiting",
  quote: q ? quote({ id: `q-${name}`, ...q }) : null,
  ...patch,
});

const run = (offers: OfferInput[], patch: Partial<ComparatorInput> = {}) =>
  compare({ packageName: "Package", projectName: "Project", asOfDate: "2026-12-14", scopeRevisionNo: 1, currency: "USD", needBy: "2027-02-15", requested, offers, ...patch });
const one = (q: Partial<QuoteInput>, patch: Partial<OfferInput> = {}) => run([offer("A", q, patch)]).offers[0]!;
const cheaper = { lines: [line({ unitPrice: "1.50" })] };

describe("landed total", () => {
  it("10 each at $2.00 + $5.00 freight + $2.00 declared tax − $1.00 discount = $26.00", () => {
    const a = one({});
    expect(a).toMatchObject({ state: "comparable", reasons: [], coveredSubtotal: "20.00", landedTotal: "26.00", taxTreatment: "included" });
    expect(a.cells[0]).toMatchObject({ state: "covered", amount: "20.00", normalizedQuantity: "10", normalizedUnitPrice: "2" });
  });

  it("rounds each line and adjustment once, half-up, and sums at that precision", () => {
    const a = one({
      lines: [line({ quantity: "10", unitPrice: "0.1005" })], // 1.005 -> 1.01
      adjustments: { freight: { status: "known", amount: "0.005" }, tax: { status: "not_applicable", amount: null }, fees: { status: "known", amount: "0.004" }, discount: { status: "not_applicable", amount: null } },
    });
    expect(a).toMatchObject({ coveredSubtotal: "1.01", landedTotal: "1.02", taxTreatment: "excluded" });
  });

  it("is the same on every run and does not change its input", () => {
    const offers = [offer("A"), offer("B", cheaper)];
    const frozen = JSON.stringify(offers);
    expect(JSON.stringify(run(offers))).toBe(JSON.stringify(run(JSON.parse(frozen))));
    expect(JSON.stringify(offers)).toBe(frozen);
  });
});

describe("unit conversion", () => {
  it("1 case of 10 equals 10 each when the conversion is evidenced", () => {
    const a = one({ lines: [line({ quantity: "1", unit: "CASE", unitPrice: "20.00", match: { conversionFactor: "10", conversionEvidence: "Quote page 1: case of 10" } })] });
    expect(a).toMatchObject({ state: "comparable", landedTotal: "26.00" });
    expect(a.cells[0]).toMatchObject({ state: "covered", quotedQuantity: "1", quotedUnit: "CASE", unitPrice: "20.00", normalizedQuantity: "10", normalizedUnitPrice: "2", conversion: { factor: "10", evidence: "Quote page 1: case of 10" } });
    expect(a.cautions).toContain("Includes a unit conversion entered by the buyer.");
  });

  it.each([
    ["no factor", { conversionFactor: null, conversionEvidence: null }],
    ["no evidence", { conversionFactor: "10", conversionEvidence: " " }],
    ["a zero factor", { conversionFactor: "0", conversionEvidence: "page 1" }],
  ])("a different unit with %s is not comparable", (_label, match) => {
    const a = one({ lines: [line({ quantity: "1", unit: "CASE", unitPrice: "20.00", match })] });
    expect(a).toMatchObject({ state: "not_comparable", landedTotal: null, coveredSubtotal: "0.00" });
    expect(a.cells[0]!.state).toBe("invalid_conversion");
    expect(a.reasons).toEqual(["Requested line 1 is quoted in a different unit without an evidenced conversion."]);
  });
});

describe("offers that are not ranked", () => {
  const cases: [string, Partial<QuoteInput>, string, string][] = [
    ["an unapproved alternate", { lines: [line({ isAlternate: true })] }, "alternate_only", "Requested line 1 is only offered as an alternate."],
    ["a pending substitution", { lines: [line({ match: { substitution: "pending" } })] }, "substitution_pending", "Requested line 1 is a substitution that has not been decided."],
    ["a rejected substitution", { lines: [line({ match: { substitution: "rejected", substitutionDecidedBy: "R. Alvarez" } })] }, "substitution_rejected", "Requested line 1 is a rejected substitution."],
    ["partial coverage", { lines: [line({ quantity: "6" })] }, "partial", "Requested line 1 quotes less than the requested quantity."],
    ["more than requested", { lines: [line({ quantity: "12" })] }, "excess", "Requested line 1 quotes more than the requested quantity."],
    ["an unclear match", { lines: [line({ match: { status: "ambiguous" } })] }, "unclear", "Requested line 1 has an unclear match."],
    ["a line that is not quoted", { lines: [line({ match: { status: "unmatched", requestedId: null } })] }, "missing", "Requested line 1 is not quoted."],
    ["split coverage", { lines: [line({ quantity: "6" }), line({ position: 2, quantity: "4" })] }, "split", "Requested line 1 is spread over several quote lines."],
  ];
  it.each(cases)("%s", (_label, q, state, reason) => {
    const a = one(q);
    expect(a).toMatchObject({ state: "not_comparable", landedTotal: null });
    expect(a.cells[0]!.state).toBe(state);
    expect(a.reasons).toEqual([reason]);
    // A cheaper but incomplete offer never beats a complete one.
    const r = run([offer("A", { ...q, lines: q.lines!.map((l) => ({ ...l, unitPrice: "0.01" })) }), offer("B")]);
    expect(r.summary).toMatchObject({ kind: "single_comparable", comparableRfqIds: ["B"], suggestedRfqId: null });
  });

  it("an approved substitution is comparable and labelled", () => {
    const a = one({ lines: [line({ match: { substitution: "approved", substitutionDecidedBy: "R. Alvarez, engineer", substitutionNote: "Gr 55 accepted" } })] });
    expect(a.state).toBe("comparable");
    expect(a.cells[0]!.substitution).toEqual({ decidedBy: "R. Alvarez, engineer", note: "Gr 55 accepted" });
    expect(a.cautions).toContain("Includes an approved substitution.");
  });

  it("an unknown fee is not zero, and a declared zero is", () => {
    const unknown = one({ adjustments: { ...quote().adjustments, fees: { status: "unknown", amount: null } } });
    expect(unknown).toMatchObject({ state: "not_comparable", landedTotal: null, coveredSubtotal: "20.00" });
    expect(unknown.reasons).toEqual(["Not stated: other fees. An unknown amount is not treated as zero."]);
    const zero = one({ adjustments: { ...quote().adjustments, fees: { status: "known", amount: "0" } } });
    expect(zero).toMatchObject({ state: "comparable", landedTotal: "26.00" });
    expect(zero.adjustments.fees).toEqual({ status: "known", amount: "0.00", counted: true });
  });

  it("an expired price is not ranked; the last valid day still is", () => {
    expect(one({ validUntil: "2026-12-13" })).toMatchObject({ state: "not_comparable", reasons: ["The quote expired on 2026-12-13."] });
    expect(one({ validUntil: "2026-12-14" }).state).toBe("comparable");
    expect(one({ validUntil: null })).toMatchObject({ state: "comparable", cautions: ["The quote states no validity date."] });
  });

  it("another currency is never converted", () => {
    expect(one({ currency: "CAD" }).reasons).toEqual(["The quote is in CAD and the package is in USD. Pier does not convert currency."]);
  });

  it("a withdrawn, out-of-date or unreviewed offer is not ranked", () => {
    expect(one({}, { replyStatus: "no_bid" }).reasons).toEqual(["The supplier's latest reply is no bid, after this quote."]);
    expect(one({}, { scopeCurrent: false }).reasons).toEqual(["The RFQ sent to this supplier asked for an earlier scope than revision 1."]);
    expect(one({ answersCurrentRfqRevision: false }).reasons).toEqual(["The reviewed quote answers an earlier RFQ revision than revision 1, the one last sent."]);
    expect(one({}, { askedIds: [] }).reasons).toEqual(["Requested line 1 was not requested from this supplier."]);
    const r = run([offer("A", null), offer("B", null, { replyStatus: "declined" }), offer("C", null, { replyStatus: "received" })]);
    expect(r.offers.map((o) => [o.state, o.reasons[0]])).toEqual([
      ["no_quote", "No reply has been recorded."],
      ["no_quote", "The supplier declined to quote."],
      ["no_quote", "A quote was received but has not been reviewed."],
    ]);
    expect(r.summary).toMatchObject({ kind: "none_comparable", suggestedRfqId: null, lowestCostRfqIds: [] });
  });

  it("lines that were not requested stay visible and out of the total", () => {
    const alt = one({ lines: [line(), line({ position: 2, isAlternate: true, match: { status: "ambiguous" } })] });
    expect(alt).toMatchObject({ state: "comparable", landedTotal: "26.00" });
    expect(one({ lines: [line(), line({ position: 2, match: { status: "ambiguous" } })] }).cells[0]!.state).toBe("unclear");
    const a = one({ lines: [line(), line({ position: 2, description: "Pallet deposit", quantity: "1", unitPrice: "25", match: { status: "unmatched", requestedId: null } })] });
    expect(a).toMatchObject({ state: "comparable", landedTotal: "26.00" });
    expect(a.otherLines).toEqual([{ position: 2, description: "Pallet deposit", amount: "25.00", why: "Not requested" }]);
  });
});

describe("tax basis", () => {
  it("an unstated basis is not ranked", () => {
    expect(one({ taxBasis: "unknown" })).toMatchObject({ state: "not_comparable", reasons: ["The quote does not say whether its prices include tax."] });
  });

  it("tax already in the prices is not added again", () => {
    const a = one({ taxBasis: "inclusive" });
    expect(a).toMatchObject({ state: "comparable", landedTotal: "24.00", taxTreatment: "included" });
    expect(a.adjustments.tax).toEqual({ status: "known", amount: "2.00", counted: false });
  });

  it("pickup and delivered prices, or different places, are not ranked against each other", () => {
    const pickup = run([offer("A"), offer("B", cheaper, { deliveryBasis: "supplier_pickup" })]);
    expect(pickup.summary).toMatchObject({ kind: "mixed_delivery_basis", lowestCostRfqIds: [], suggestedRfqId: null });
    expect(classifyChoice(pickup, "B")).toBe("override");
    expect(run([offer("A"), offer("B", cheaper, { deliveryLocation: "Yard 9" })]).summary.kind).toBe("mixed_delivery_basis");
    expect(run([offer("A", {}, { deliveryBasis: "other" }), offer("B", cheaper, { deliveryBasis: "other" })]).summary.kind).toBe("mixed_delivery_basis");
    expect(run([offer("A"), offer("B", cheaper, { deliveryNotes: "Supplier unloads" })]).summary.kind).toBe("mixed_delivery_basis");
    expect(run([offer("A", {}, { deliveryLocation: " gate   2\n" }), offer("B", cheaper)]).summary).toMatchObject({ kind: "lowest_cost", suggestedRfqId: "B" });
    // An offer that is not comparable anyway does not block the rest.
    expect(run([offer("A"), offer("B", cheaper), offer("C", null, { deliveryBasis: "supplier_pickup" })]).summary.kind).toBe("lowest_cost");
  });

  it("totals with and without tax are not ranked against each other", () => {
    const untaxed = { adjustments: { ...quote().adjustments, tax: { status: "not_applicable" as const, amount: null } } };
    const r = run([offer("A"), offer("B", untaxed)]);
    expect(r.offers.map((o) => [o.state, o.landedTotal, o.taxTreatment])).toEqual([["comparable", "26.00", "included"], ["comparable", "24.00", "excluded"]]);
    expect(r.summary).toMatchObject({ kind: "mixed_tax_basis", lowestCostRfqIds: [], suggestedRfqId: null });
    expect(run([offer("A", untaxed), offer("B", { ...untaxed, ...cheaper })]).summary).toMatchObject({ kind: "lowest_cost", suggestedRfqId: "B" });
  });
});

describe("summary", () => {
  it("a single comparable offer is not a competitive winner", () => {
    const r = run([offer("A"), offer("B", null)]);
    expect(r.summary).toMatchObject({ kind: "single_comparable", comparableRfqIds: ["A"], lowestCostRfqIds: [], suggestedRfqId: null });
    expect(r.summary.statements[0]).toMatch(/only comparable offer.*not a competitive result/);
  });

  it("the lowest landed total is suggested when no comparable offer is faster", () => {
    const r = run([offer("A"), offer("B", cheaper), offer("C", { ...cheaper, validUntil: "2026-01-01", lines: [line({ unitPrice: "0.5" })] })]);
    expect(r.summary).toMatchObject({ kind: "lowest_cost", comparableRfqIds: ["A", "B"], lowestCostRfqIds: ["B"], fastestRfqIds: ["A", "B"], suggestedRfqId: "B" });
    expect(r.summary.statements).toEqual(["B has the lowest landed total, at 21.00 USD.", "No comparable offer is faster (14 days after order)."]);
  });

  it("a faster but costlier bid is shown as a tradeoff, with no suggestion", () => {
    const r = run([offer("A", { leadTimeDays: 5 }), offer("B", cheaper)]);
    expect(r.summary).toMatchObject({ kind: "tradeoff", lowestCostRfqIds: ["B"], fastestRfqIds: ["A"], suggestedRfqId: null });
    expect(r.summary.statements).toEqual([
      "B has the lowest landed total, at 21.00 USD.",
      "A is 9 days faster (5 against 14 days after order) and costs 5.00 USD more.",
      "Which matters more is the buyer's call; Pier does not score cost against time.",
    ]);
  });

  it("every offer on the cost and time tradeoff is a supported choice; a beaten one is an override", () => {
    const r = run([
      offer("cheap", { ...cheaper, leadTimeDays: 30 }),
      offer("middle", { leadTimeDays: 14 }),
      offer("fast", { leadTimeDays: 5, lines: [line({ unitPrice: "3" })] }),
      offer("beaten", { leadTimeDays: 20, lines: [line({ unitPrice: "4" })] }),
    ]);
    expect(r.summary).toMatchObject({ kind: "tradeoff", lowestCostRfqIds: ["cheap"], fastestRfqIds: ["fast"], tradeoffRfqIds: ["middle", "fast"] });
    const legacy = { ...r, sourcingPlan: undefined };
    expect(["cheap", "middle", "fast", "beaten"].map((id) => classifyChoice(legacy, id))).toEqual(["selected", "selected", "selected", "override"]);
  });

  it("lead times with different starting points are not compared", () => {
    const r = run([offer("A", { leadTimeDays: 5, leadTimeTrigger: "after_approved_submittals" }), offer("B", cheaper)]);
    expect(r.summary).toMatchObject({ kind: "lowest_cost", fastestRfqIds: [], suggestedRfqId: "B" });
    expect(r.summary.statements[1]).toMatch(/Lead times cannot be set side by side/);
    const missing = run([offer("A", { leadTimeDays: null }), offer("B", cheaper)]);
    expect(missing.summary.fastestRfqIds).toEqual([]);
    expect(missing.offers[0]!.leadTime.evidence).toBe("insufficient");
    expect(missing.offers[0]!.cautions).toContain("No lead time is stated.");
  });

  it("equal lowest totals are a tie, not a pick", () => {
    expect(run([offer("A"), offer("B")]).summary).toMatchObject({ kind: "tie", lowestCostRfqIds: ["A", "B"], suggestedRfqId: null });
  });

  it("never claims a delivery date or that the need-by date is met", () => {
    const r = run([offer("A"), offer("B", cheaper)]);
    expect(r.summary.schedule).toBe(
      "The package need-by date is 2027-02-15. Lead times run from each supplier's stated starting point, so Pier does not work out delivery dates or say whether an offer meets the date.",
    );
    expect(JSON.stringify(r)).not.toMatch(/meets the (deadline|need-by)|will arrive|delivery date of/i);
  });
});
