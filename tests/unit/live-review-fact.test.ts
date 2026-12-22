import { expect, it } from "vitest";
import { reviewedFact } from "../../src/server/gc-intake/gmail-live-test";

const evidence = (...values: (string | number | undefined)[]) => values.map((value) => ({ value, quote: "Lead weeks: 36" }));

it("makes a stated value provisional", () => {
  expect(reviewedFact({ field: "lead_weeks", state: "unresolved", evidence: evidence(36) }, "u"))
    .toMatchObject({ state: "provisional", reviewedBy: "u" });
});

it("makes a value stated with a condition provisional and marks it conditional, condition kept", () => {
  const fact = reviewedFact({ field: "lead_weeks", state: "uncertain", qualification: "Holds only if the mill confirms",
    evidence: evidence(36) }, "u");
  expect(fact).toMatchObject({ state: "provisional", conditional: true, qualification: "Holds only if the mill confirms" });
});

it("leaves an uncertain fact with no value, no condition or two values as it is", () => {
  const states = (fact: Parameters<typeof reviewedFact>[0]) => reviewedFact(fact, "u").state;
  expect(states({ state: "uncertain", qualification: "Not a commitment until confirmed", evidence: [] })).toBe("uncertain");
  expect(states({ state: "uncertain", qualification: "q", evidence: evidence(undefined) })).toBe("uncertain");
  expect(states({ state: "uncertain", evidence: evidence(36) })).toBe("uncertain");
  expect(states({ state: "uncertain", qualification: "q", evidence: evidence(36, 40) })).toBe("uncertain");
  expect(states({ state: "conflicting", qualification: "q", evidence: evidence(36, 40) })).toBe("conflicting");
  expect(states({ state: "unknown", evidence: [] })).toBe("unknown");
});
