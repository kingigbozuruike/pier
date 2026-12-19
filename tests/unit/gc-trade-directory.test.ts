import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  approvedAddresses, approvedRecipient, contactForPackage, contactsForPackage, parseTradeDirectory, readTradeDirectoryCsv,
  replySenderMatches,
} from "../../src/server/gc-intake/trade-directory";

const file = (path: string) => readFileSync(path);
const directory = readTradeDirectoryCsv(file("docs/demo/summit/trade-directory.csv"));

it("reads the approved demonstration directory, keeping the pending firm with its reason", () => {
  expect(directory.map((contact) => contact.id))
    .toEqual(["steel-a", "steel-b", "mech", "elec", "roof", "glaze", "rebar"]);
  expect(directory.filter((contact) => contact.status === "approved")).toHaveLength(6);
  expect(directory.at(-1)).toMatchObject({ id: "rebar", status: "pending", packages: ["foundations"],
    company: "Sable Rebar and Post-Tension", relationship: "Prospect, insurance certificate outstanding" });
  expect(directory[0]).toMatchObject({ id: "steel-a", trade: "Structural steel - mill and fabrication",
    company: "Kestrel Iron Works LLC", address: "kingparamount101+steel-a@gmail.com", packages: ["steel"],
    contactName: "Dale Brannigan", status: "approved" });
});

it("offers the approved contacts for one package, preferred first", () => {
  expect(contactsForPackage(directory, "steel").map((contact) => contact.id)).toEqual(["steel-a", "steel-b"]);
  expect(contactsForPackage(directory, "cooling").map((contact) => contact.id)).toEqual(["mech"]);
  expect(contactsForPackage(directory, "foundations")).toEqual([]);
  expect(contactsForPackage(directory, "nonexistent")).toEqual([]);
});

it("resolves exactly one contact for a package and says why it refuses otherwise", () => {
  expect(contactForPackage(directory, "steel", "steel-b"))
    .toMatchObject({ company: "Ridgeline Steel Fabricators", address: "kingparamount101+steel-b@gmail.com" });
  expect(() => contactForPackage(directory, "steel", "mech"))
    .toThrow("Trade directory contact mech is not approved for package steel");
  expect(() => contactForPackage(directory, "foundations", "rebar"))
    .toThrow("Trade directory contact rebar is pending, so it may not be invited");
  expect(() => contactForPackage(directory, "steel", "no-such-contact"))
    .toThrow("No approved trade directory contact has the id no-such-contact");
});

it("derives the pilot allowlist from the approved contacts alone", () => {
  const addresses = approvedAddresses(directory);
  expect(addresses).toHaveLength(6);
  expect(addresses).toContain("kingparamount101+steel-a@gmail.com");
  expect(addresses).toContain("kingparamount101+steel-b@gmail.com");
  expect(addresses).not.toContain("kingparamount101+rebar@gmail.com");
  expect(approvedRecipient(addresses, "KingParamount101+Steel-A@gmail.com")).toBe("kingparamount101+steel-a@gmail.com");
  expect(approvedRecipient(addresses, "kingparamount101+rebar@gmail.com")).toBeNull();
  expect(approvedRecipient(addresses, "kingparamount101@gmail.com")).toBeNull();
});

it("refuses a directory that cannot be applied deterministically", () => {
  const row = { trade: "Steel", company: "A firm", address: "a@example.test", packages: ["steel"], status: "approved",
    contactName: "A Person", relationship: "Preferred" };
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a" }, { ...row, id: "steel-a", address: "b@example.test" }]))
    .toThrow("repeats the contact id steel-a");
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a" }, { ...row, id: "steel-b" }]))
    .toThrow("gives steel-b an address another contact already holds");
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a", packages: ["steel", "steel"] }]))
    .toThrow("repeats a package for steel-a");
  expect(() => parseTradeDirectory([{ ...row, id: "Steel A" }])).toThrow();
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a", address: "not-an-address" }])).toThrow();
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a", packages: [] }])).toThrow();
  expect(() => parseTradeDirectory([{ ...row, id: "steel-a", status: "archived" }])).toThrow();
  expect(() => parseTradeDirectory([])).toThrow();
});

it("refuses a directory file that does not carry the exact headings or complete rows", () => {
  expect(() => readTradeDirectoryCsv(Buffer.from("trade_code,company\nsteel-a,A firm\n"))).toThrow("exact expected headings");
  const good = file("docs/demo/summit/trade-directory.csv").toString("utf8");
  const short = good.split("\n").map((line, index) => index === 2 ? "steel-a,Steel,steel,Kestrel" : line).join("\n");
  expect(() => readTradeDirectoryCsv(Buffer.from(short))).toThrow(/does not have 12 cells/);
  expect(() => readTradeDirectoryCsv(Buffer.from(good.replace("kingparamount101+steel-b@gmail.com",
    "kingparamount101+steel-a@gmail.com")))).toThrow("address another contact already holds");
});

it("reads the protected policy and the directory artifact it names", async () => {
  const { mkdtemp, writeFile, chmod } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { parsePilotPolicy, readPilotPolicy } = await import("../../src/server/gc-intake/pilot-policy");
  const folder = await mkdtemp(join(tmpdir(), "pier-policy-"));
  const policyFile = join(folder, "policy.json");
  const body = JSON.stringify({
    projects: [{ projectId: "5d5c1a8e-3a1a-4f5d-9d6e-2c1b0a9f8e7d", jobIds: ["SUM-104"],
      subjectPhrases: ["Summit Office"] }],
    directoryFile: "docs/demo/summit/trade-directory.csv",
  });
  await writeFile(policyFile, body);
  await chmod(policyFile, 0o600);
  const policy = await readPilotPolicy(policyFile);
  expect(policy.projects[0]).toEqual({ projectId: "5d5c1a8e-3a1a-4f5d-9d6e-2c1b0a9f8e7d", jobIds: ["SUM-104"],
    subjectPhrases: ["Summit Office"] });
  expect(policy.directoryFile.endsWith("docs/demo/summit/trade-directory.csv")).toBe(true);
  expect(policy.directory.filter((contact) => contact.status === "approved")).toHaveLength(6);

  await chmod(policyFile, 0o644);
  await expect(readPilotPolicy(policyFile)).rejects.toThrow("not a protected bounded file");
  expect(() => parsePilotPolicy({ projects: [], directoryFile: "x.csv" })).toThrow();
  expect(() => parsePilotPolicy({ directories: [] })).toThrow();
});

it("accepts a plus-addressed contact's own base mailbox and nothing else", () => {
  const contact = "kingparamount101+steel-a@gmail.com";
  expect(replySenderMatches(contact, "kingparamount101+steel-a@gmail.com")).toBe(true);
  expect(replySenderMatches(contact, "KingParamount101+Steel-A@Gmail.com")).toBe(true);
  // Gmail cannot send from a + alias without a verified alias, so the plain base mailbox answers.
  expect(replySenderMatches(contact, "kingparamount101@gmail.com")).toBe(true);
  // Another tag on the same mailbox, another mailbox, or another domain is not this contact.
  expect(replySenderMatches(contact, "kingparamount101+steel-b@gmail.com")).toBe(false);
  expect(replySenderMatches(contact, "someone@gmail.com")).toBe(false);
  expect(replySenderMatches(contact, "kingparamount101@elsewhere.test")).toBe(false);
  // A contact with no tag only answers from its exact address.
  expect(replySenderMatches("trade@example.test", "trade@example.test")).toBe(true);
  expect(replySenderMatches("trade@example.test", "sales@example.test")).toBe(false);
});
