import { expect, it } from "vitest";
import {
  compareOffers, comparisonNote, type CounterpartyIdentity, type CounterpartyOffer,
} from "../../src/server/gc-intake/supplier-comparison";
import { offersForPackage, comparePackage } from "../../src/server/gc-intake/live-comparison";
import { containsWholeNumber } from "../../src/server/gc-intake/model-interpretation";

const contact = (id: string, address = `${id}@pilot.example.test`): CounterpartyIdentity =>
  ({ id, company: `${id} company`, trade: "structural steel", address, approved: true });

const offer = (overrides: Partial<CounterpartyOffer> & { id: string }): CounterpartyOffer => ({
  inquiryId: overrides.inquiryId ?? `inquiry-${overrides.id}`,
  counterparty: contact(overrides.id),
  price: { amount: "1000.00", currency: "USD", basis: "per tonne" },
  exclusions: null, leadWeeks: null, reviewed: true, ...overrides,
});

it("compares two independent directory contacts on the same currency and basis, lowest first", () => {
  const result = compareOffers([
    offer({ id: "alpha-mills", price: { amount: "1240.50", currency: "USD", basis: "per tonne" }, leadWeeks: 34 }),
    offer({ id: "beta-fabrication", price: { amount: "1180.00", currency: "USD", basis: "per tonne" } }),
  ]);
  expect(result.state).toBe("comparable");
  if (result.state !== "comparable") return;
  expect(result.offers.map((item) => item.counterparty.id)).toEqual(["beta-fabrication", "alpha-mills"]);
  expect(result.lowest.amount).toBe("1180.00");
  expect(result.spread).toBe("60.50");
  expect(result.currency).toBe("USD");
  expect(result.note).toBe(comparisonNote);
});

it("treats two contacts that share one pilot inbox domain as two independent counterparties", () => {
  const result = compareOffers([
    offer({ id: "steel-a", counterparty: contact("steel-a", "pilot+steel-a@example.test") }),
    offer({ id: "steel-b", counterparty: contact("steel-b", "pilot+steel-b@example.test") }),
  ]);
  expect(result.state).toBe("comparable");
  expect(result.state === "comparable" ? result.offers.map((item) => item.counterparty.id) : [])
    .toEqual(["steel-a", "steel-b"]);
});

it("will not compare one contact against itself, however many addresses it used", () => {
  const result = compareOffers([
    offer({ id: "steel-a", inquiryId: "a" }),
    offer({ id: "steel-a", inquiryId: "b", counterparty: contact("steel-a", "second@example.test") }),
  ]);
  expect(result.state).toBe("single");
  expect(result.state === "single" ? result.counterparty.id : "").toBe("steel-a");
  expect(result.state === "single" ? result.reason : "")
    .toMatch(/needs a second, independent counterparty/);
});

it("refuses a comparison that is not like for like instead of normalising it", () => {
  const differentBasis = compareOffers([
    offer({ id: "alpha-mills", price: { amount: "1240.50", currency: "USD", basis: "per tonne" } }),
    offer({ id: "beta-fabrication", price: { amount: "980.00", currency: "USD", basis: "per square metre" } }),
  ]);
  expect(differentBasis.state).toBe("incomparable");
  expect(differentBasis.state === "incomparable" ? differentBasis.reason : "").toMatch(/not like for like/);

  const differentCurrency = compareOffers([
    offer({ id: "alpha-mills", price: { amount: "1240.50", currency: "USD", basis: "per tonne" } }),
    offer({ id: "beta-fabrication", price: { amount: "1100.00", currency: "EUR", basis: "per tonne" } }),
  ]);
  expect(differentCurrency.state).toBe("incomparable");

  const differentExclusions = compareOffers([
    offer({ id: "alpha-mills", exclusions: "Excludes delivery" }),
    offer({ id: "beta-fabrication", exclusions: "Excludes delivery and erection" }),
  ]);
  expect(differentExclusions.state).toBe("incomparable");
  expect(differentExclusions.state === "incomparable" ? differentExclusions.reason : "").toMatch(/different scope/);
});

it("refuses to compare an offer whose inquiry was not pinned to an approved directory contact", () => {
  const unlisted = compareOffers([
    offer({ id: "alpha-mills" }),
    offer({ id: "unlisted:sales@beta.example", counterparty: { id: "unlisted:sales@beta.example",
      company: "Not an approved directory contact", trade: "unlisted", address: "sales@beta.example", approved: false } }),
  ]);
  expect(unlisted.state).toBe("incomparable");
  expect(unlisted.state === "incomparable" ? unlisted.reason : "").toMatch(/not pinned to an approved trade directory contact/);
});

it("will not call one counterparty a comparison, or compare an unreviewed or unpriced reply", () => {
  expect(compareOffers([offer({ id: "alpha-mills" })])).toMatchObject({ state: "single",
    counterparty: { id: "alpha-mills", approved: true },
    reason: "One counterparty has stated a price. A comparison needs a second, independent counterparty." });
  expect(compareOffers([offer({ id: "alpha-mills", reviewed: false }), offer({ id: "beta-fabrication", reviewed: false })])
    .state).toBe("none");
  expect(compareOffers([offer({ id: "alpha-mills", price: null }), offer({ id: "beta-fabrication", price: null })])
    .state).toBe("none");
  expect(compareOffers([])).toMatchObject({ state: "none" });
});

it("reads offers off stored reply facts and keeps an unpriced reply unpriced", () => {
  const contacts = {
    a: { id: "alpha-mills", trade: "structural steel", company: "Alpha Mills", address: "pilot+alpha@example.test" },
    b: { id: "beta-fabrication", trade: "structural steel", company: "Beta Fabrication", address: "pilot+beta@example.test" },
  };
  const offers = offersForPackage([
    { id: "a", counterparty: contacts.a, recipient: "pilot+alpha@example.test", reviewed: true, facts: [
      { field: "unit_price", state: "unresolved", evidence: [{ value: "1240.50" }] },
      { field: "price_currency", state: "unresolved", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "unresolved", evidence: [{ value: "per tonne" }] },
      { field: "lead_weeks", state: "proposed", evidence: [{ value: 34 }] },
    ] },
    { id: "b", counterparty: contacts.b, recipient: "pilot+beta@example.test", reviewed: true, facts: [
      { field: "unit_price", state: "unknown", evidence: [] },
      { field: "exclusions", state: "proposed", evidence: [{ value: "Excludes delivery" }] },
    ] },
  ]);
  expect(offers[0]).toMatchObject({ counterparty: { id: "alpha-mills", approved: true }, leadWeeks: 34,
    price: { amount: "1240.50", currency: "USD", basis: "per tonne" } });
  expect(offers[1]).toMatchObject({ counterparty: { id: "beta-fabrication", approved: true }, price: null, leadWeeks: null,
    exclusions: "Excludes delivery" });
  const priced = [
    { id: "a", counterparty: contacts.a, recipient: "pilot+alpha@example.test", reviewed: true, facts: [
      { field: "unit_price", state: "unresolved", evidence: [{ value: "1240.50" }] },
      { field: "price_currency", state: "unresolved", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "unresolved", evidence: [{ value: "per tonne" }] },
    ] },
    { id: "b", counterparty: contacts.b, recipient: "pilot+beta@example.test", reviewed: true, facts: [
      { field: "unit_price", state: "unresolved", evidence: [{ value: "1180.00" }] },
      { field: "price_currency", state: "unresolved", evidence: [{ value: "USD" }] },
      { field: "price_basis", state: "unresolved", evidence: [{ value: "per tonne" }] },
    ] },
  ];
  expect(comparePackage(priced)).toMatchObject({ state: "comparable", lowest: { counterparty: { id: "beta-fabrication" } } });
});

it("keeps a row recorded before contacts were pinned out of the set instead of inventing one", () => {
  const legacy = offersForPackage([{ id: "old", counterparty: null, recipient: "trade@example.invalid", reviewed: true,
    facts: [] }]);
  expect(legacy[0]!.counterparty).toEqual({ id: "unlisted:trade@example.invalid",
    company: "Not an approved directory contact", trade: "unlisted", address: "trade@example.invalid", approved: false });
});

it("counts a price a review accepted, and refuses an uncertain, unknown or unreviewed one", () => {
  const facts = (state: string) => [{ field: "unit_price", state, evidence: [{ value: "1240.50" }] },
    { field: "price_currency", state, evidence: [{ value: "USD" }] },
    { field: "price_basis", state, evidence: [{ value: "per tonne" }] }];
  const offers = offersForPackage([
    { id: "a", counterparty: contact("alpha-mills"), recipient: "alpha-mills@example.test", reviewed: true, facts: facts("unresolved") },
    { id: "b", counterparty: contact("beta-fabrication"), recipient: "beta-fabrication@example.test", reviewed: true, facts: facts("uncertain") },
    { id: "c", counterparty: contact("gamma-supply"), recipient: "gamma-supply@example.test", reviewed: true, facts: facts("proposed") },
  ]);
  expect(offers[0]!.price).not.toBeNull();
  expect(offers[1]!.price).toBeNull();
  expect(offers[2]!.price).toBeNull();
  // The review step turns a cited reply value into a provisional fact; that is the normal reviewed case.
  const reviewedOffers = offersForPackage([{ id: "a", counterparty: contact("alpha-mills"),
    recipient: "alpha-mills@example.test", reviewed: true, facts: facts("provisional") }]);
  expect(reviewedOffers[0]!.price).toMatchObject({ amount: "1240.50", currency: "USD", basis: "per tonne" });
  // With one real price left, there is nothing to compare.
  expect(comparePackage([
    { id: "a", counterparty: contact("alpha-mills"), recipient: "alpha-mills@example.test", reviewed: true, facts: facts("unresolved") },
    { id: "b", counterparty: contact("beta-fabrication"), recipient: "beta-fabrication@example.test", reviewed: true, facts: facts("uncertain") },
  ])).toMatchObject({ state: "single", counterparty: { id: "alpha-mills" } });
});

it("matches an amount only as a whole number inside the quoted text", () => {
  expect(containsWholeNumber("steel at 1200 per tonne", "1200")).toBe(true);
  expect(containsWholeNumber("steel at 1,200 per tonne", "1200")).toBe(true);
  expect(containsWholeNumber("steel at 12,000 per tonne", "1200")).toBe(false);
  expect(containsWholeNumber("steel at 1200 per tonne", "12")).toBe(false);
  expect(containsWholeNumber("steel at 120 per tonne", "12")).toBe(false);
  expect(containsWholeNumber("steel at 1200.50 per tonne", "1200")).toBe(false);
  expect(containsWholeNumber("steel at 1200 per tonne", "1200.50")).toBe(false);
  expect(containsWholeNumber("at 1200", "1200")).toBe(true);
  // Sentence punctuation next to a price is not part of the number.
  expect(containsWholeNumber("Our price is USD 1200.", "1200")).toBe(true);
  expect(containsWholeNumber("USD 1200, ex works", "1200")).toBe(true);
  expect(containsWholeNumber("The price, 1200, is firm.", "1200")).toBe(true);
  // A unit letter or another digit touching the amount is refused.
  expect(containsWholeNumber("USD 1200x", "1200")).toBe(false);
  expect(containsWholeNumber("USD 1200.50", "1200")).toBe(false);
  expect(containsWholeNumber("USD 12,000", "1200")).toBe(false);
  expect(containsWholeNumber("USD 120", "12")).toBe(false);
});
