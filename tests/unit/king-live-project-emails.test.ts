import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { composeInquiryBody, type InquiryGrounding } from "../../src/server/gc-intake/inquiry-draft";
import { citePackage } from "../../src/server/gc-intake/inquiry-plan";
import { contactsForPackage, readTradeDirectoryCsv } from "../../src/server/gc-intake/trade-directory";
import type { DocumentReading } from "../../src/server/project-intake/reading";
import { mergeReadings } from "../../src/server/project-intake/register";

/**
 * The readings King's own live project stored: weaker than the test set, because on that read the owner
 * program's answer missed the package table, so the scope the documents gave the steel was "tower above
 * Level 1" and the switchgear's a schedule remark. The six inquiries composed from them must still say each
 * package's own name and never one of those remarks.
 */
const stored = JSON.parse(readFileSync("tests/fixtures/live-model/king-live-project/readings.json", "utf8")) as
  { f: string; proposal: DocumentReading }[];
const register = mergeReadings(stored.map((item, index) => ({ id: `doc-${index}`, filename: item.f, reading: item.proposal })));
const directory = readTradeDirectoryCsv(readFileSync("docs/demo/summit/trade-directory.csv"));

function kingEmails() {
  return register.packages.flatMap((pkg) => {
    const cited = citePackage(pkg, register);
    return contactsForPackage(directory, pkg.code).map((contact) => {
      const grounding: InquiryGrounding = {
        projectName: "Summit Office Development", jobReference: "SUM-104", packageLabel: cited.label, packageCode: cited.code,
        scope: cited.scope!, needBy: cited.needBy, readiness: cited.readiness, dependsOn: cited.dependsOn,
        informationNeeded: cited.openItems, counterpart: { company: contact.company, contactName: contact.contactName, trade: contact.trade },
        documentNames: ["attached.pdf"], returnBy: "2026-12-29",
      };
      return { code: cited.code, label: cited.label, to: contact.address, company: contact.company, scope: cited.scope, body: composeInquiryBody(grounding).replaceAll("\r\n", "\n") };
    });
  });
}

describe("the inquiries composed from King's own stored readings", () => {
  const emails = kingEmails();

  it("prepares the six, each with its own package's name as the scope", () => {
    expect(emails.map((email) => [email.code, email.company, email.scope])).toEqual([
      ["cooling", "Coldwater Mechanical Systems", "Cooling equipment"],
      ["glazing", "Vireo Glazing Systems", "Curtain wall and glazing"],
      ["roofing", "Northpeak Roofing and Envelope", "Roof assembly"],
      ["steel", "Kestrel Iron Works LLC", "Structural steel framing"],
      ["steel", "Ridgeline Steel Fabricators", "Structural steel framing"],
      ["switchgear", "Loomis Electric and Switchgear", "Electrical switchgear"],
    ]);
  });

  it("quotes no remark, no figure from a clause and no work the documents do not state", () => {
    for (const email of emails) {
      expect(email.body, email.company).not.toMatch(/bus rating|tower above|warranty|heat gain|ASTM|erect|install|follow the column/i);
      expect(email.body, email.company).not.toMatch(/\.(pdf|csv)\b|\bline \d+|conflict|disagree|reconcil|[<>]|\d{4}-\d{2}-\d{2}/i);
      expect(email.body.match(/^Scope: /gm), email.company).toHaveLength(1);
    }
  });

  it("carries the schedule's weeks and each package's own open items once", () => {
    const steel = emails.find((email) => email.code === "steel")!.body;
    expect(steel).toContain("Required on site: Project week 48 (29 November 2027)");
    expect(steel.match(/ST-02/g)).toHaveLength(1);
    expect(steel).toContain("ST-03");
    expect(emails.find((email) => email.code === "switchgear")!.body).toContain("Required on site: Project week 56 (24 January 2028)");
    expect(emails.find((email) => email.code === "switchgear")!.body).toContain("EL-05");
  });
});

describe("the reader is told to prefer a package table", () => {
  it("reads a package's scope from its own row and never from a remark that mentions it", async () => {
    const { readingSystem } = await import("../../src/server/project-intake/reading");
    expect(readingSystem).toContain("read every package from that table");
    expect(readingSystem).toContain("is not the package's scope");
    expect(readingSystem).toContain("use null for its scope rather than a remark");
  });
});
