import { expect, it } from "vitest";
import { liveReplyFacts } from "../../src/server/gc-intake/gmail-live-forecast";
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

it("never promotes a certainty of commitment the model was unsure of", () => {
  const unsure = { field: "certainty", state: "uncertain", qualification: "Cannot be called a commitment until the mill confirms",
    evidence: evidence("commitment") };
  expect(reviewedFact(unsure, "u").state).toBe("uncertain");
  expect(reviewedFact({ ...unsure, evidence: evidence("estimate") }, "u")).toMatchObject({ state: "provisional", conditional: true });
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

type Facts = Parameters<typeof liveReplyFacts>[2];
const fact = (field: string, state: string, value: string | number, extra: object = {}): [string, Facts extends Map<string, infer F> ? F : never] =>
  [field, { field, state, evidence: [{ value, quote: "q", source: { artifactId: "a", providerSourceId: "p", location: "Body line 1" } }],
    ...extra }];

it("reads a conditional lead time's certainty as at most an estimate, and flags the revision as conditional", () => {
  const facts = new Map([fact("lead_weeks", "provisional", 36, { conditional: true, qualification: "Holds only if the mill confirms" }),
    fact("certainty", "provisional", "commitment")]);
  const { evidence, conditional } = liveReplyFacts("steel", "m", facts);
  expect(conditional).toBe(true);
  expect(evidence.certainty).toMatchObject({ state: "found", value: "estimate" });
  expect(evidence.leadWeeks).toMatchObject({ state: "found", value: 36 });
});

it("leaves the certainty of a lead time with no condition as the trade stated it", () => {
  const facts = new Map([fact("lead_weeks", "provisional", 36), fact("certainty", "provisional", "commitment")]);
  const { evidence, conditional } = liveReplyFacts("steel", "m", facts);
  expect(conditional).toBe(false);
  expect(evidence.certainty).toMatchObject({ state: "found", value: "commitment" });
});
