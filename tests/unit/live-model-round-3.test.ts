import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateInquiryOpening, type InquiryGrounding } from "../../src/server/gc-intake/inquiry-draft";
import { prepareGmailInterpretation } from "../../src/server/gc-intake/model-interpretation";
import { researchFindings } from "../../src/server/gc-intake/web-research";
import { documentLines, readDocumentText } from "../../src/server/project-intake/documents";
import { readingOrder, validateReading, type DocumentReading } from "../../src/server/project-intake/reading";
import { mergeReadings } from "../../src/server/project-intake/register";

/**
 * The third supervised run of the production prompts (the head after the round-2 repair), every call
 * accepted. These are the provider's answers as stored, held to the production validators.
 */
const demo = (path: string) => readFileSync(`docs/demo/summit/${path}`, "utf8").replaceAll("\r\n", "\n");

for (const round of ["round-3", "round-3b", "round-4a", "round-4b"].map((name) => `tests/fixtures/live-model/${name}`)) {
const answer = (path: string) => JSON.parse(readFileSync(`${round}/${path}.json`, "utf8")) as unknown;

describe(`the four documents (${round.split("/").pop()})`, () => {
  const files = ["milestone-schedule.csv", "milestone-schedule.pdf", "owner-program.pdf", "architect-schematic-design.pdf"];
  const read = async () => {
    const known: string[] = [];
    const readings = new Map<string, DocumentReading>();
    for (const file of [...files].sort((left, right) => readingOrder(left) - readingOrder(right))) {
      const text = await readDocumentText(readFileSync(`docs/demo/summit/${file}`));
      if (text.state !== "text_read") throw new Error(text.reason);
      const reading = validateReading(answer(`reader/${file}`), documentLines(text.text), { knownCodes: known });
      for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
      readings.set(file, reading);
    }
    return [...readings].map(([filename, reading]) => ({ id: filename, filename, reading }));
  };

  it.each([["in reading order", false], ["in the opposite order", true]])("merges the release weeks both documents state, %s", async (_, reversed) => {
    const documents = await read();
    const merged = mergeReadings(reversed ? [...documents].reverse() : documents);
    const week = (field: { state: string; value?: { week: number | null } }) => (field.state === "supported" ? field.value?.week : field.state);
    expect(Object.fromEntries(merged.packages.map((pkg) => [pkg.code, [week(pkg.needBy), week(pkg.releaseStart)]]))).toEqual({
      steel: [48, 16], roofing: [52, 30], cooling: [54, 24], switchgear: [56, 26], glazing: [58, 30] });
    // The CSV states a date beside each release week and the PDF only the week: one fact, said two ways.
    const steel = merged.packages.find((pkg) => pkg.code === "steel")!;
    if (steel.releaseStart.state !== "supported") throw new Error("not supported");
    expect(steel.releaseStart.value).toEqual({ date: "2027-04-19", week: 16 });
    expect(steel.releaseStart.evidence.map((item) => item.document).sort()).toEqual(["milestone-schedule.csv", "milestone-schedule.pdf"]);
  });

  it.each([["in reading order", false], ["in the opposite order", true]])("keeps all nine open design items with their owner and week, %s", async (_, reversed) => {
    const documents = await read();
    const merged = mergeReadings(reversed ? [...documents].reverse() : documents);
    // The narrative lists nine rows. One answer of the model left out the first of them (GI-01): nothing
    // Pier holds can add what the model did not return, so that answer is held to the eight it did.
    const returned = ["EL-05", "EN-06", "GL-08", "ME-04", "ME-09", "RO-07", "ST-02", "ST-03"];
    const omitted = round.endsWith("3b");
    expect(merged.openItems.map((item) => item.reference).sort()).toEqual(omitted ? returned : [...returned, "GI-01"].sort());
    expect(merged.openItems.every((item) => item.owner && item.week)).toBe(true);
    if (!omitted) expect(merged.openItems.find((item) => item.reference === "GI-01")).toMatchObject({ owner: "Owner (geotech)", week: 8 });
    expect(merged.openItems.find((item) => item.reference === "ST-02")).toMatchObject({ owner: "Structural engineer", week: 12 });
  });
});

describe(`the mail, research and drafts (${round.split("/").pop()})`, () => {
  it("reads the project email's identity", () => {
    const file = demo("project-email.txt");
    const { facts } = prepareGmailInterpretation("project", file.slice(file.indexOf("\n\n") + 2)).check(answer("email/project-email"));
    expect(facts.map((fact) => [fact.field, fact.evidence[0]!.value])).toEqual(expect.arrayContaining([
      ["project_name", "Summit Office Development"], ["job_reference", "SUM-104"]]));
  });

  it("accepts every reply, read both ways where the check read it both ways, with each quote in its reply", () => {
    const names = readdirSync(`${round}/replies`).map((name) => name.replace(/\.json$/, "")).sort();
    expect(names).toHaveLength(round.includes("round-4") ? 18 : 12);
    for (const name of names) {
      const text = demo(`replies/${name.replace(/\.followup$/, "")}.txt`);
      const { facts } = prepareGmailInterpretation("reply", text, name.endsWith(".followup") ? "followup" : undefined).check(answer(`replies/${name}`));
      for (const fact of facts) for (const { quote } of fact.evidence) expect(text, `${name} ${fact.field}`).toContain(quote);
    }
  });

  it("reads the research and both drafts", () => {
    const research = researchFindings(answer("research/steel-lead-time"), []);
    expect(research.notes.length).toBeGreaterThan(0);
    for (const name of ["steel", "cooling"]) {
      const request = answer(`draft/${name}.request`) as { messages: [{ content: string }] };
      const given = JSON.parse(request.messages[0].content) as { project: { name: string; jobReference: string };
        package: { code: string; label: string; scope: string; scopeSource: string | null; requiredOnSite: string; designReadiness: string; dependsOn: string | null };
        stillOpenInTheDocuments: string[]; documentsNamedInTheInquiry: string[]; counterpart: InquiryGrounding["counterpart"]; askedToReplyBy: string };
      const grounding: InquiryGrounding = { projectName: given.project.name, jobReference: given.project.jobReference,
        packageLabel: given.package.label, packageCode: given.package.code, scope: given.package.scope, scopeSource: given.package.scopeSource,
        needBy: given.package.requiredOnSite, readiness: given.package.designReadiness, dependsOn: given.package.dependsOn,
        informationNeeded: given.stillOpenInTheDocuments, counterpart: given.counterpart, documentNames: given.documentsNamedInTheInquiry,
        returnBy: given.askedToReplyBy };
      expect(validateInquiryOpening(answer(`draft/${name}`), grounding).length).toBeGreaterThan(160);
    }
  });
});
}
