import { expect, it } from "vitest";
import { compareOffers, comparisonNote, type CounterpartyOffer } from "../../src/server/gc-intake/supplier-comparison";
import { offersForPackage, comparePackage } from "../../src/server/gc-intake/live-comparison";

const offer = (overrides: Partial<CounterpartyOffer> & { senderDomain: string }): CounterpartyOffer => ({
  inquiryId: overrides.inquiryId ?? `inquiry-${overrides.senderDomain}`,
  price: { amount: "1000.00", currency: "USD", basis: "per tonne" },
  exclusions: null, leadWeeks: null, reviewed: true, ...overrides,
});

it("compares two independent counterparties on the same currency and basis, lowest first", () => {
  const result = compareOffers([
    offer({ senderDomain: "alpha.example", price: { amount: "1240.50", currency: "USD", basis: "per tonne" }, leadWeeks: 34 }),
    offer({ senderDomain: "beta.example", price: { amount: "1180.00", currency: "USD", basis: "per tonne" } }),
  ]);
  expect(result.state).toBe("comparable");
  if (result.state !== "comparable") return;
  expect(result.offers.map((item) => item.senderDomain)).toEqual(["beta.example", "alpha.example"]);
  expect(result.lowest.amount).toBe("1180.00");
  expect(result.spread).toBe("60.50");
  expect(result.currency).toBe("USD");
  expect(result.note).toBe(comparisonNote);
});

it("refuses a comparison that is not like for like instead of normalising it", () => {
  const differentBasis = compareOffers([
    offer({ senderDomain: "alpha.example", price: { amount: "1240.50", currency: "USD", basis: "per tonne" } }),
    offer({ senderDomain: "beta.example", price: { amount: "980.00", currency: "USD", basis: "per square metre" } }),
  ]);
  expect(differentBasis.state).toBe("incomparable");
  expect(differentBasis.state === "incomparable" ? differentBasis.reason : "").toMatch(/not like for like/);

  const differentCurrency = compareOffers([
    offer({ senderDomain: "alpha.example", price: { amount: "1240.50", currency: "USD", basis: "per tonne" } }),
    offer({ senderDomain: "beta.example", price: { amount: "1100.00", currency: "EUR", basis: "per tonne" } }),
  ]);
  expect(differentCurrency.state).toBe("incomparable");

  const differentExclusions = compareOffers([
    offer({ senderDomain: "alpha.example", exclusions: "Excludes delivery" }),
    offer({ senderDomain: "beta.example", exclusions: "Excludes delivery and erection" }),
  ]);
  expect(differentExclusions.state).toBe("incomparable");
  expect(differentExclusions.state === "incomparable" ? differentExclusions.reason : "").toMatch(/different scope/);
});

it("will not call one counterparty a comparison, or compare an unreviewed or unpriced reply", () => {
  expect(compareOffers([offer({ senderDomain: "alpha.example" })])).toEqual({ state: "single",
    senderDomain: "alpha.example",
    reason: "One counterparty has stated a price. A comparison needs a second, independent counterparty." });
  expect(compareOffers([offer({ senderDomain: "alpha.example", reviewed: false }),
    offer({ senderDomain: "beta.example", reviewed: false })])).toMatchObject({ state: "none" });
  expect(compareOffers([offer({ senderDomain: "alpha.example", price: null }),
    offer({ senderDomain: "beta.example", price: null })])).toMatchObject({ state: "none" });
  expect(compareOffers([])).toMatchObject({ state: "none" });
});

it("reads offers off stored reply facts and keeps an unpriced reply unpriced", () => {
  const offers = offersForPackage([
    { id: "a", recipient: "sales@Alpha.Example", reviewed: true, facts: [
      { field: "unit_price", state: "proposed", evidence: [{ value: "1240.50" }] },
      { field: "price_currency", state: "proposed", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "proposed", evidence: [{ value: "per tonne" }] },
      { field: "lead_weeks", state: "proposed", evidence: [{ value: 34 }] },
    ] },
    { id: "b", recipient: "sales@beta.example", reviewed: true, facts: [
      { field: "unit_price", state: "unknown", evidence: [] },
      { field: "exclusions", state: "proposed", evidence: [{ value: "Excludes delivery" }] },
    ] },
  ]);
  expect(offers[0]).toMatchObject({ senderDomain: "alpha.example", leadWeeks: 34,
    price: { amount: "1240.50", currency: "USD", basis: "per tonne" } });
  expect(offers[1]).toMatchObject({ senderDomain: "beta.example", price: null, leadWeeks: null,
    exclusions: "Excludes delivery" });
  expect(comparePackage([
    { id: "a", recipient: "sales@alpha.example", reviewed: true, facts: [
      { field: "unit_price", state: "proposed", evidence: [{ value: "1240.50" }] },
      { field: "price_currency", state: "proposed", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "proposed", evidence: [{ value: "per tonne" }] },
    ] },
    { id: "b", recipient: "sales@beta.example", reviewed: true, facts: [
      { field: "unit_price", state: "proposed", evidence: [{ value: "1180.00" }] },
      { field: "price_currency", state: "proposed", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "proposed", evidence: [{ value: "per tonne" }] },
    ] },
  ])).toMatchObject({ state: "comparable", lowest: { senderDomain: "beta.example" } });
});
