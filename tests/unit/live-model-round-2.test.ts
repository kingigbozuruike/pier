import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prepareGmailInterpretation } from "../../src/server/gc-intake/model-interpretation";
import { validateInquiryOpening, type InquiryGrounding } from "../../src/server/gc-intake/inquiry-draft";
import { researchFindings } from "../../src/server/gc-intake/web-research";
import { documentLines, readDocumentText } from "../../src/server/project-intake/documents";
import { readingOrder, validateReading, type DocumentReading } from "../../src/server/project-intake/reading";
import { mergeReadings } from "../../src/server/project-intake/register";

/**
 * What the live model actually returned in the second supervised run (claude-sonnet-4-6 for mail, research
 * and drafts, haiku 4.5 for documents), held to the production validators and to the texts it read. These
 * are provider answers, not hand-written ones.
 */
const round = "tests/fixtures/live-model/round-2";
const answer = (path: string) => JSON.parse(readFileSync(`${round}/${path}.json`, "utf8")) as unknown;
const demo = (path: string) => readFileSync(`docs/demo/summit/${path}`, "utf8").replaceAll("\r\n", "\n");

describe("the email that opens a project", () => {
  const body = () => { const file = demo("project-email.txt"); return file.slice(file.indexOf("\n\n") + 2); };

  it("keeps the labelled project facts when the model also cites the prose that repeats one of them", () => {
    const { facts, dropped } = prepareGmailInterpretation("project", body()).check(answer("email/project-email"));
    const evidence = (field: string) => facts.find((fact) => fact.field === field)?.evidence.map(({ value, quote }) => [value, quote]);
    expect(evidence("project_name")).toEqual([["Summit Office Development", "Project name: Summit Office Development"]]);
    expect(evidence("job_reference")).toEqual([["SUM-104", "Job reference: SUM-104"]]);
    expect(evidence("location")).toEqual([["1180 Kestrel Parkway, Summit Ridge, Colorado", "Location: 1180 Kestrel Parkway, Summit Ridge, Colorado"]]);
    expect(facts.every((fact) => fact.state === "provisional")).toBe(true);
    // The scope lines were nominated without the value Pier needs to hold them to, so they are left out.
    expect(facts.some((fact) => fact.field === "scope")).toBe(false);
    expect(dropped).toEqual(["scope: Unsupported citation"]);
  });

  it("refuses only when no project identity can be verified", () => {
    const wrap = (facts: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ facts }) }] });
    const check = prepareGmailInterpretation("project", body());
    expect(() => check.check(wrap([{ field: "project_name", citations: [{ line: 11, quote: "Project name: Something Else" }] },
      { field: "job_reference", citations: [{ line: 12, quote: "Job reference: SUM-999" }] }]))).toThrow();
    expect(() => check.check(wrap([{ field: "location", citations: [{ line: 13, quote: "Location: 1180 Kestrel Parkway, Summit Ridge, Colorado" }] }]))).toThrow(/identity/);
    const kept = check.check(wrap([{ field: "project_name", citations: [{ line: 11, quote: "Project name: Something Else" }] },
      { field: "job_reference", citations: [{ line: 12, quote: "Job reference: SUM-104" }] }]));
    expect(kept.facts.map((fact) => fact.field)).toEqual(["job_reference"]);
  });
});

describe("trade replies", () => {
  const replies = () => readdirSync(`${round}/replies`).filter((name) => name.endsWith(".json")).map((name) => name.replace(/\.json$/, "")).sort();
  const run = (name: string) => {
    const base = name.replace(/\.followup$/, "");
    const checked = prepareGmailInterpretation("reply", demo(`replies/${base}.txt`), name.endsWith(".followup") ? "followup" : undefined)
      .check(answer(`replies/${name}`));
    const fact = (field: string) => checked.facts.find((item) => item.field === field);
    const value = (field: string) => fact(field)?.evidence[0]?.value;
    return { ...checked, fact, value };
  };
  const text = (name: string) => demo(`replies/${name.replace(/\.followup$/, "")}.txt`);

  it("accepts every one of the twelve answers", () => {
    expect(replies()).toHaveLength(12);
    for (const name of replies()) expect(() => run(name), name).not.toThrow();
  });

  it("never stores a quote that is not in the reply or a number that is not in its quote", () => {
    for (const name of replies()) {
      for (const fact of run(name).facts) {
        for (const { quote, value } of fact.evidence) {
          expect(text(name), `${name} ${fact.field}`).toContain(quote);
          if (typeof value === "number" || ["unit_price"].includes(fact.field)) {
            expect(quote.replace(/,(?=\d{3})/g, ""), `${name} ${fact.field}`).toContain(String(value));
          }
        }
      }
    }
  });

  it("reads the declining reply as no lead time and no price", () => {
    for (const name of ["glazing-decline", "glazing-decline.followup"]) {
      const { facts } = run(name);
      for (const fact of facts) {
        if (["lead_weeks", "unit_price", "price_currency"].includes(fact.field)) {
          expect(fact.state, `${name} ${fact.field}`).toBe("unknown");
          expect(fact.evidence.every((item) => item.value === undefined)).toBe(true);
        }
        if (fact.field === "certainty") expect(fact.state).toBe("unknown");
      }
    }
  });

  it("reads the stated weeks, basis, certainty and price of each initial reply from its own text", () => {
    const priced = (name: string) => { const { value } = run(name); return [value("lead_weeks"), value("certainty"), value("unit_price"), value("price_currency"), value("price_basis")]; };
    expect(priced("steel-a-initial")).toEqual([34, "estimate", "1240", "USD", "per ton"]);
    expect(priced("steel-b-initial")).toEqual([32, "estimate", "1380", "USD", "per ton"]);
    expect(priced("roofing-initial")).toEqual([22, "estimate", "14", "USD", "per square foot"]);
    expect(priced("steel-a-revised-lead")).toEqual([40, "estimate", "1240", "USD", "per ton"]);
    expect(priced("steel-a-alternate-confirmed")).toEqual([36, "estimate", "1325", "USD", "per ton"]);
    expect(priced("switchgear-initial")).toEqual([30, "estimate", undefined, undefined, undefined]);
    expect(priced("mechanical-design-readiness")).toEqual([30, "estimate", undefined, undefined, undefined]);
    expect(run("steel-a-initial").value("lead_basis")).toBe("from release of approved shop drawings and mill order placement");
    expect(run("steel-b-initial").value("lead_basis")).toMatch(/^from contract execution, on the rolling slot .*week 20$/);
    expect(run("steel-a-initial").value("exclusions")).toMatch(/^erection labor and crane; connection design/);
    expect(run("steel-b-initial").value("exclusions")).toMatch(/^fireproofing; freight;/);
  });

  it("does not take the alternate mill's USD 85 add-on for a unit price", () => {
    for (const name of ["steel-a-alternate-mill", "steel-a-alternate-mill.followup"]) {
      const { facts, dropped } = run(name);
      expect(facts.map((fact) => fact.field), name).not.toContain("unit_price");
      expect(facts.map((fact) => fact.field), name).not.toContain("price_currency");
      expect(dropped.join(" "), name).toMatch(/unit_price: An amount that adjusts another price/);
    }
    // The revised-lead reply states the same add-on, but its unit price is the 1240 on its own labelled line.
    expect(run("steel-a-revised-lead").value("unit_price")).toBe("1240");
  });

  it("keeps the alternate mill's 36 weeks conditional and never a commitment", () => {
    const first = run("steel-a-alternate-mill");
    expect(first.fact("lead_weeks")).toMatchObject({ state: "uncertain" });
    expect(first.value("lead_weeks")).toBe(36);
    expect(first.fact("lead_weeks")?.qualification).toMatch(/commitment|confirm/);
    expect(first.value("certainty")).not.toBe("commitment");
    const followup = run("steel-a-alternate-mill.followup");
    expect(followup.value("certainty")).not.toBe("commitment");
    expect(followup.fact("certainty")?.state).toBe("uncertain");
    expect(followup.fact("supplier_schedule_assertion")?.evidence[0]?.value).toMatch(/if mill order is placed within 10 business days/);
    for (const fact of [...first.facts, ...followup.facts]) expect(fact.state).not.toBe("provisional");
  });

  it("trims a long qualification and drops nothing else for it", () => {
    const { fact, dropped } = run("steel-a-alternate-confirmed");
    expect(fact("certainty")?.qualification?.length).toBeLessThanOrEqual(240);
    expect(fact("certainty")?.qualification).toMatch(/\.\.\.$/);
    expect(dropped).toEqual([]);
  });
});

describe("the reply parsing rules", () => {
  const reply = "Morgan,\n\nLead weeks: 30\nUnit price: 1200\nPrice currency: USD\n";
  const check = (facts: unknown[]) => prepareGmailInterpretation("reply", reply).check(
    { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ facts }) }] });
  const lead = { field: "lead_weeks", state: "proposed", value: 30, citations: [{ line: 3 }] };

  it("reads a state it does not know as uncertain, never as proposed", () => {
    const { facts, dropped } = check([{ ...lead, state: "estimate" }]);
    expect(facts[0]).toMatchObject({ field: "lead_weeks", state: "uncertain" });
    expect(dropped[0]).toMatch(/read as uncertain/);
  });

  it("drops the one field whose number is not in its quote and keeps the rest", () => {
    const { facts, dropped } = check([lead, { field: "unit_price", state: "proposed", value: "120", citations: [{ line: 4 }] },
      { field: "price_currency", state: "proposed", value: "USD", citations: [{ line: 5 }] }]);
    expect(facts.map((fact) => fact.field)).toEqual(["lead_weeks"]);
    expect(dropped.join(" ")).toMatch(/unit_price: Unsupported citation/);
  });

  it("does not keep a lead time whose number is not in its quote", () => {
    expect(() => check([{ ...lead, value: 31 }])).toThrow(/Unsupported citation/);
  });

  it("refuses a reply only when something was proposed and nothing could be verified", () => {
    expect(() => check([{ ...lead, citations: [{ line: 99 }] }])).toThrow();
    expect(check([]).facts).toEqual([]);
  });
});

describe("public-source research", () => {
  it("keeps the note and the gaps when the model's commentary runs long, and never cuts a quote", () => {
    const result = researchFindings(answer("research/steel-lead-time"), []);
    expect(result.dropped).toBe(0);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]!.finding.length).toBeLessThanOrEqual(240);
    expect(result.notes[0]!.citations.map((item) => item.quote)).toEqual([
      "Structural steel fabrication and delivery from U.S. mills is typically running 14 to 20 weeks in many U.S. markets",
      "For W24 and larger, we're getting estimates of 50-to-52-week lead times",
      "structural steel lead times have stretched to 40–45 weeks at large fabricators"]);
    expect(result.gaps).toHaveLength(3);
    expect(result.gaps.every((gap) => gap.length <= 240)).toBe(true);
    expect(result.gaps[1]).toBe("Lead times specific to the Summit Office Development project location or its identified fabricators/suppliers could not be established from public sources.");
  });
});

describe("inquiry drafts", () => {
  for (const name of ["steel", "cooling"]) {
    it(`accepts the ${name} opening the model wrote at its natural length`, () => {
      const request = answer(`draft/${name}.request`) as { messages: [{ content: string }] };
      const given = JSON.parse(request.messages[0].content) as {
        project: { name: string; jobReference: string }; package: { code: string; label: string; scope: string; scopeSource: string | null;
          requiredOnSite: string; designReadiness: string; dependsOn: string | null };
        stillOpenInTheDocuments: string[]; documentsNamedInTheInquiry: string[];
        counterpart: InquiryGrounding["counterpart"]; askedToReplyBy: string };
      const grounding: InquiryGrounding = { projectName: given.project.name, jobReference: given.project.jobReference,
        packageLabel: given.package.label, packageCode: given.package.code, scope: given.package.scope, scopeSource: given.package.scopeSource,
        needBy: given.package.requiredOnSite, readiness: given.package.designReadiness, dependsOn: given.package.dependsOn,
        informationNeeded: given.stillOpenInTheDocuments, counterpart: given.counterpart, documentNames: given.documentsNamedInTheInquiry,
        returnBy: given.askedToReplyBy };
      const opening = validateInquiryOpening(answer(`draft/${name}`), grounding);
      expect(opening.length).toBeGreaterThan(1_100);
      expect(opening).toContain("SUM-104");
      expect(() => validateInquiryOpening(answer(`draft/${name}`), { ...grounding, informationNeeded: [] , returnBy: "2026-12-31" })).toThrow(/figure/);
    });
  }
});

describe("the open items of the four documents", () => {
  const linesOf = async (file: string) => {
    const text = await readDocumentText(readFileSync(`docs/demo/summit/${file}`));
    if (text.state !== "text_read") throw new Error(text.reason);
    return documentLines(text.text);
  };
  const files = ["milestone-schedule.csv", "milestone-schedule.pdf", "owner-program.pdf", "architect-schematic-design.pdf"];
  const read = async () => {
    const known: string[] = [];
    const readings = new Map<string, DocumentReading>();
    for (const file of [...files].sort((left, right) => readingOrder(left) - readingOrder(right))) {
      const reading = validateReading(answer(`reader/${file}`), await linesOf(file), { knownCodes: known });
      for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
      readings.set(file, reading);
    }
    return [...readings].map(([filename, reading]) => ({ id: filename, filename, reading }));
  };

  it.each([["in reading order", false], ["in the opposite order", true]])("gives every item its owner and week %s", async (_, reversed) => {
    const documents = await read();
    const merged = mergeReadings(reversed ? [...documents].reverse() : documents);
    expect(merged.openItems.map((item) => item.reference).sort()).toEqual(
      ["EL-05", "EN-06", "GL-08", "ME-04", "ME-09", "RO-07", "ST-02", "ST-03"]);
    expect(merged.openItems.every((item) => item.owner && item.week)).toBe(true);
    const st02 = merged.openItems.find((item) => item.reference === "ST-02");
    expect([st02?.owner, st02?.week]).toEqual(["Structural engineer", 12]);
    const el05 = merged.openItems.find((item) => item.reference === "EL-05");
    expect([el05?.owner, el05?.week]).toEqual(["Owner (utility)", 18]);
  });
});
