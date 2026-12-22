import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { documentLines, readDocumentText } from "../../src/server/project-intake/documents";
import { ReadingRefused, readingOrder, validateReading, type DocumentReading } from "../../src/server/project-intake/reading";
import { mergeReadings } from "../../src/server/project-intake/register";

/**
 * What the live document reader actually returned for the four Summit documents (haiku 4.5, the first
 * supervised run), held to the production validator. These are provider answers, not hand-written
 * ones: they carry the habits a real answer has, such as a bare "value" where the prompt asked for
 * "text", a fenced block, an object with null parts for a fact the document does not state, a job
 * reference that is the document's own control number, and a narrative that ran out of room.
 */
const fixtures = "tests/fixtures/live-model/reader";
const raw = (file: string) => JSON.parse(readFileSync(`${fixtures}/${file}.json`, "utf8")) as unknown;
const linesOf = async (file: string) => {
  const text = await readDocumentText(readFileSync(`docs/demo/summit/${file}`));
  if (text.state !== "text_read") throw new Error(text.reason);
  return documentLines(text.text);
};

async function readAll() {
  const known: string[] = [];
  const readings = new Map<string, DocumentReading>();
  for (const file of ["milestone-schedule.csv", "milestone-schedule.pdf", "owner-program.pdf"]
    .sort((left, right) => readingOrder(left) - readingOrder(right))) {
    const reading = validateReading(raw(file), await linesOf(file), { knownCodes: known });
    for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
    readings.set(file, reading);
  }
  return readings;
}

it("reads the schedule CSV the provider returned, including a fact it reported as an object with null parts", async () => {
  const csv = validateReading(raw("milestone-schedule.csv"), await linesOf("milestone-schedule.csv"));
  expect(csv.project.name).toBeNull();
  expect(csv.project.startDate).toMatchObject({ date: "2027-01-04", line: 2 });
  expect(csv.packages.map((pkg) => [pkg.code, pkg.needBy?.date, pkg.releaseStart?.week])).toEqual([
    ["steel", "2027-11-29", 16], ["roofing", "2027-12-27", 30], ["cooling", "2028-01-10", 24],
    ["switchgear", "2028-01-24", 26], ["glazing", "2028-02-07", 30]]);
  expect(csv.packages.map((pkg) => pkg.dependsOn?.code ?? null)).toEqual([null, "steel", null, "cooling", "steel"]);
  expect(csv.dropped).toEqual([]);
});

it("does not take a document's control number for the job reference or the required week for a release", async () => {
  const readings = await readAll();
  for (const file of ["milestone-schedule.pdf", "owner-program.pdf"]) {
    expect(readings.get(file)!.project.jobReference).toBeNull();
    expect(readings.get(file)!.dropped?.join(" ")).toMatch(/job reference: a document control number/);
  }
  // The program has no procurement-start column: it put week 48 in release_start, which is the
  // required week read twice and so is not stored.
  expect(readings.get("owner-program.pdf")!.packages.every((pkg) => pkg.releaseStart === null)).toBe(true);
  expect(readings.get("owner-program.pdf")!.dropped?.join(" ")).toMatch(/release week: not before the required-on-site week/);
  expect(readings.get("owner-program.pdf")!.project).toMatchObject({
    location: { text: "1180 Kestrel Parkway, Summit Ridge, Colorado" },
    owner: { text: "Summit Ridge Development LLC" }, architect: { text: "Halstead & Pike Architects" },
    startDate: { date: "2027-01-04" } });
});

it("merges the three complete answers into the five packages, each once, with the week the schedule states", async () => {
  const readings = await readAll();
  const merged = mergeReadings([...readings].map(([filename, reading]) => ({ id: filename, filename, reading })));
  expect(merged.packages.map((pkg) => pkg.code)).toEqual(["cooling", "glazing", "roofing", "steel", "switchgear"]);
  const weeks = Object.fromEntries(merged.packages.map((pkg) => [pkg.code, [
    pkg.needBy.state === "supported" ? pkg.needBy.value.week : null,
    pkg.releaseStart.state === "supported" ? pkg.releaseStart.value.week : null]]));
  expect(weeks).toEqual({ steel: [48, 16], roofing: [52, 30], cooling: [54, 24], switchgear: [56, 26], glazing: [58, 30] });
  expect(merged.projectFields.jobReference.state).toBe("missing");
  expect(merged.startDate).toMatchObject({ state: "supported", value: "2027-01-04" });
  // Wording that merely contains another is one scope (the roofing, cooling and switchgear lines); the
  // two that differ in substance are still flagged, never merged by guesswork.
  expect(merged.ambiguities.every((text) => /disagree about the scope/.test(text))).toBe(true);
  expect(merged.ambiguities).toHaveLength(2);
});

it("refuses the narrative the provider cut off, and says so instead of reading half of it", async () => {
  expect(() => validateReading(raw("architect-schematic-design.pdf"), [])).toThrow(ReadingRefused);
  expect(() => validateReading(raw("architect-schematic-design.pdf"), [])).toThrow(/cut off/);
});

it("holds the narrative's habits to the package set the listing documents settled", async () => {
  // What it would have said had it finished: sub-items as packages, its own codes, the open-item
  // week as a required week, and dependencies on design items.
  const lines = await linesOf("architect-schematic-design.pdf");
  const row = (needle: string) => lines.findIndex((line) => line.includes(needle)) + 1;
  const answer = { document_type: "schematic", project: { name: null, job_reference: { line: 1, quote: "HPA-2614-SD-100", value: "HPA-2614-SD-100" } },
    packages: [
      { label: "Structural steel frame", code: "structural_steel", need_by: { line: row("ST-02"), quote: "12", week: 12 }, depends_on: null },
      { label: "Steel", code: "steel", scope: { line: row("ST-02"), quote: "Column and beam sizing and mill order list", value: "Column and beam sizing" },
        need_by: { line: row("ST-02"), quote: "12", week: 12 },
        depends_on: { line: row("GI-01"), quote: "GI-01 Final geotechnical report", code: "geotechnical_report" } },
      { label: "Steel connections", code: "steel_connections" },
    ],
    open_items: [
      { reference: "ST-02", item: "Column and beam sizing and mill order list", owner: "Structural engineer", week: 12,
        affects: ["steel", "structural_steel"], line: row("ST-02"), quote: lines[row("ST-02") - 1]!.trim() },
      { reference: "ST-99", item: "An item the document never lists", owner: "Architect", week: 3, affects: [], line: row("ST-02"),
        quote: "ST-99 An item the document never lists" },
    ] };
  const envelope = { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }] };
  const reading = validateReading(envelope, lines, { knownCodes: ["steel", "roofing", "cooling", "switchgear", "glazing"] });
  expect(reading.packages.map((pkg) => pkg.code)).toEqual(["steel"]);
  expect(reading.packages[0]).toMatchObject({ needBy: null, dependsOn: null });
  expect(reading.project.jobReference).toBeNull();
  expect(reading.openItems).toEqual([{ reference: "ST-02", text: "Column and beam sizing and mill order list",
    owner: "Structural engineer", week: 12, affects: ["steel"], line: row("ST-02"), quote: lines[row("ST-02") - 1]!.trim() }]);
  expect(reading.informationNeeded).toEqual(["ST-02 Column and beam sizing and mill order list, owed by Structural engineer in project week 12"]);
  expect(reading.dropped?.join("\n")).toMatch(/structural_steel is not a package the project's listing names/);
  expect(reading.dropped?.join("\n")).toMatch(/steel_connections is not a package/);
  expect(reading.dropped?.join("\n")).toMatch(/Steel need-by/);
  expect(reading.dropped?.join("\n")).toMatch(/geotechnical_report is not a package/);
  expect(reading.dropped?.join("\n")).toMatch(/open item 2: .*not in the document/);
});
