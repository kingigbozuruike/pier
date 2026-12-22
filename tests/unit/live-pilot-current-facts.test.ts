import { describe, expect, it } from "vitest";
import { pilotCopy } from "../../src/server/live-pilot/copy";
import { currentFacts } from "../../src/server/live-pilot/register";
import { provisional as provisionalValue, type PilotFact } from "../../src/server/live-pilot/work";

const fact = (field: string, value: string | number, state = "provisional"): PilotFact =>
  ({ field, state, evidence: [{ value }] });
const price = (amount: string, currency = "USD", basis = "per ton") =>
  [fact("unit_price", amount), fact("price_currency", currency), fact("price_basis", basis)];
const valueOf = (facts: PilotFact[], field: string) => facts.find((item) => item.field === field)?.evidence[0]?.value;

describe("a firm's current answer is its newest word on each point", () => {
  const first = [fact("lead_weeks", 34), fact("exclusions", "erection labor"), ...price("1240")];

  it("takes the later price, currency and basis together and keeps the earlier price beside it", () => {
    const { facts, previousPrice } = currentFacts(first, [[fact("lead_weeks", 36), ...price("1325"), fact("exclusions", "galvanizing")]]);
    expect(valueOf(facts, "unit_price")).toBe("1325");
    expect(valueOf(facts, "lead_weeks")).toBe(36);
    expect(previousPrice).toEqual({ amount: "1240", currency: "USD", basis: "per ton" });
  });

  it("keeps the standing exclusions and shows what a later answer adds beside them, not in their place", () => {
    const { facts, laterExclusions } = currentFacts(first, [[fact("lead_weeks", 36), fact("exclusions", "galvanizing")]]);
    expect(valueOf(facts, "exclusions")).toBe("erection labor");
    expect(laterExclusions).toBe("galvanizing");
    expect(currentFacts(first, [[fact("exclusions", "Erection Labor")]]).laterExclusions).toBeNull();
    expect(currentFacts(first, [[fact("lead_weeks", 40)]]).laterExclusions).toBeNull();
  });

  it("keeps what a later reply does not state", () => {
    const { facts, previousPrice } = currentFacts(first, [[fact("lead_weeks", 40)]]);
    expect(valueOf(facts, "unit_price")).toBe("1240");
    expect(valueOf(facts, "exclusions")).toBe("erection labor");
    expect(previousPrice).toBeNull();
  });

  it("does not let an unknown, an uncertain or an incomplete price replace a stated one", () => {
    const later = [[fact("unit_price", "1400", "uncertain"), fact("price_currency", "USD")], [fact("exclusions", "x", "unknown")],
      [fact("unit_price", "1500"), fact("price_currency", "USD")]];
    const { facts, previousPrice } = currentFacts(first, later);
    expect([valueOf(facts, "unit_price"), valueOf(facts, "exclusions")]).toEqual(["1240", "erection labor"]);
    expect(previousPrice).toBeNull();
  });

  it("keeps a conditional price as the current one and the condition with it", () => {
    const conditional = [fact("unit_price", "1325"), fact("price_currency", "USD"), fact("price_basis", "per ton")]
      .map((item) => item.field === "unit_price" ? { ...item, qualification: "Price is conditional on mill confirmation." } : item);
    const { facts, previousPrice } = currentFacts(first, [conditional]);
    expect(facts.find((item) => item.field === "unit_price")).toMatchObject({ evidence: [{ value: "1325" }],
      qualification: "Price is conditional on mill confirmation." });
    expect(previousPrice).toMatchObject({ amount: "1240" });
    expect(pilotCopy.work.priceCondition("Price is conditional on mill confirmation.")).toBe("Price not confirmed: Price is conditional on mill confirmation.");
  });

  it("says the earlier price the way the lead time says its earlier figure", () => {
    const work = pilotCopy.work;
    expect(work.price("1325", "USD", "per ton", null)).toBe("USD 1325 per ton");
    expect(work.price("1325", "USD", "per ton", { amount: "1240", currency: "USD", basis: "per ton" })).toBe("USD 1325 per ton, up from 1240");
    expect(work.price("1100", "USD", "per ton", { amount: "1240", currency: "USD", basis: "per ton" })).toBe("USD 1100 per ton, down from 1240");
    expect(work.price("90", "USD", "per foot", { amount: "1240", currency: "USD", basis: "per ton" })).toBe("USD 90 per foot, earlier USD 1240 per ton");
  });
});

describe("the one value a reviewed fact states", () => {
  const stated = (values: (string | number)[], state = "provisional"): PilotFact[] =>
    [{ field: "lead_weeks", state, evidence: values.map((value) => ({ value })) }];

  it("counts a figure cited twice, on its labelled line and in the prose, as one figure", () => {
    expect(provisionalValue(stated([30, 30]), "lead_weeks")).toBe(30);
    expect(provisionalValue(stated([22]), "lead_weeks")).toBe(22);
  });

  it("gives no value for two different figures, an unreviewed fact or a fact with no evidence", () => {
    expect(provisionalValue(stated([30, 32]), "lead_weeks")).toBeNull();
    expect(provisionalValue(stated([30], "proposed"), "lead_weeks")).toBeNull();
    expect(provisionalValue(stated([]), "lead_weeks")).toBeNull();
  });
});
