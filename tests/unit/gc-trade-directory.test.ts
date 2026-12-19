import { expect, it } from "vitest";
import {
  approvedAddresses, approvedRecipient, contactForPackage, contactsForPackage, parseTradeDirectory,
} from "../../src/server/gc-intake/trade-directory";
import { parsePilotPolicy } from "../../src/server/gc-intake/pilot-policy";

const directory = parseTradeDirectory([
  { id: "steelworks-mills", trade: "structural steel", company: "Steelworks Mills",
    address: "Pilot+Steel@Example.test", packages: ["steel"] },
  { id: "harbor-fabrication", trade: "structural steel", company: "Harbor Fabrication",
    address: "pilot+fabrication@example.test", packages: ["steel"] },
  { id: "northloop-mechanical", trade: "mechanical", company: "Northloop Mechanical",
    address: "pilot+mechanical@example.test", packages: ["cooling", "switchgear"] },
]);

it("selects the contacts approved for one package, in stable id order", () => {
  expect(contactsForPackage(directory, "steel").map((contact) => contact.id))
    .toEqual(["harbor-fabrication", "steelworks-mills"]);
  expect(contactsForPackage(directory, "roofing")).toEqual([]);
  expect(directory[0]!.address).toBe("pilot+steel@example.test");
});

it("resolves exactly one contact for a package and says why it refuses otherwise", () => {
  expect(contactForPackage(directory, "cooling", "northloop-mechanical"))
    .toMatchObject({ company: "Northloop Mechanical", trade: "mechanical" });
  expect(() => contactForPackage(directory, "steel", "northloop-mechanical"))
    .toThrow("Trade directory contact northloop-mechanical is not approved for package steel");
  expect(() => contactForPackage(directory, "steel", "no-such-contact"))
    .toThrow("No approved trade directory contact has the id no-such-contact");
});

it("derives the pilot allowlist from the directory alone", () => {
  expect(approvedAddresses(directory)).toEqual([
    "pilot+fabrication@example.test", "pilot+mechanical@example.test", "pilot+steel@example.test"]);
  expect(approvedRecipient(approvedAddresses(directory), "PILOT+Steel@example.test")).toBe("pilot+steel@example.test");
  expect(approvedRecipient(approvedAddresses(directory), "someone@elsewhere.test")).toBeNull();
  expect(approvedRecipient(approvedAddresses(directory), "steel@example.test")).toBeNull();
});

it("refuses a directory that cannot be applied deterministically", () => {
  const base = { trade: "structural steel", company: "Steelworks Mills", packages: ["steel"] };
  expect(() => parseTradeDirectory([{ ...base, id: "steelworks-mills", address: "a@example.test" },
    { ...base, id: "steelworks-mills", address: "b@example.test" }])).toThrow("repeats the contact id steelworks-mills");
  expect(() => parseTradeDirectory([{ ...base, id: "steelworks-mills", address: "a@example.test" },
    { ...base, id: "harbor-fabrication", address: "a@example.test" }]))
    .toThrow("gives harbor-fabrication an address another contact already holds");
  expect(() => parseTradeDirectory([{ ...base, id: "steelworks-mills", address: "a@example.test", packages: ["steel", "steel"] }]))
    .toThrow("repeats a package for steelworks-mills");
  expect(() => parseTradeDirectory([{ ...base, id: "Steel Works", address: "a@example.test" }])).toThrow();
  expect(() => parseTradeDirectory([{ ...base, id: "steelworks-mills", address: "not-an-address" }])).toThrow();
  expect(() => parseTradeDirectory([{ ...base, id: "steelworks-mills", address: "a@example.test", packages: [] }])).toThrow();
  expect(() => parseTradeDirectory([])).toThrow();
});

it("parses the protected policy as projects plus one approved directory", () => {
  const policy = parsePilotPolicy({
    projects: [{ projectId: "5d5c1a8e-3a1a-4f5d-9d6e-2c1b0a9f8e7d", jobIds: ["SUM-104"],
      subjectPhrases: ["Summit Office"] }],
    directory: [{ id: "steelworks-mills", trade: "structural steel", company: "Steelworks Mills",
      address: "pilot+steel@example.test", packages: ["steel"] }],
  });
  expect(policy.projects[0]).toMatchObject({ jobIds: ["SUM-104"], expectedSenders: [] });
  expect(policy.directory.map((contact) => contact.id)).toEqual(["steelworks-mills"]);
  expect(() => parsePilotPolicy({
    projects: [{ projectId: "5d5c1a8e-3a1a-4f5d-9d6e-2c1b0a9f8e7d", jobIds: ["SUM-104"], subjectPhrases: ["Summit"] }],
    directory: [],
  })).toThrow();
  expect(() => parsePilotPolicy({ directory: [] })).toThrow();
});
