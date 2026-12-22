import { expect, it } from "vitest";
import { dateByHint, dateInQuote, weekInQuote } from "../../src/server/project-intake/dates";
import { documentMimeType, readDocumentText } from "../../src/server/project-intake/documents";
import { documentTypeLabels, packageCode, ReadingRefused, storedReadingSchema, validateReading } from "../../src/server/project-intake/reading";
import { mergeReadings, type ReadDocument } from "../../src/server/project-intake/register";
import { daysBetween, projectWeek } from "../../src/server/project-intake/schedule";
import { lineOf, packageRows, packageWorkbook, programMarkdown, scheduleCsv, schematicNarrative,
  specificationPages, summitStart, textPdf } from "../fixtures/project-intake/summit";

const envelope = (value: unknown) => ({
  id: "msg_fixture", type: "message", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify(value) }],
  usage: { input_tokens: 4000, output_tokens: 220 },
});

const cited = (text: string, needle: string) => lineOf(text, needle);

it("counts project weeks from the project's own start date and refuses what it cannot count", () => {
  expect(projectWeek(summitStart, "2027-11-29")).toBe(48);
  expect(projectWeek(summitStart, "2027-11-01")).toBe(44);
  expect(projectWeek(summitStart, summitStart)).toBe(1);
  expect(projectWeek(summitStart, "2027-01-10")).toBe(1);
  expect(projectWeek(summitStart, "2027-01-11")).toBe(2);
  expect(projectWeek(summitStart, "2027-01-01")).toBeNull();
  expect(projectWeek("2027-02-30", "2027-03-01")).toBeNull();
  expect(daysBetween(summitStart, "2027-11-29")).toBe(329);
  expect(daysBetween("not-a-date", summitStart)).toBeNull();
});

it("reads the real fixture formats the intake accepts and says when it cannot", async () => {
  const markdown = await readDocumentText(Buffer.from(programMarkdown(), "utf8"));
  expect(markdown.state).toBe("text_read");
  expect(markdown.state === "text_read" ? markdown.text : "").toContain("Notice to proceed: 2027-01-04");

  const workbook = await readDocumentText(packageWorkbook());
  expect(workbook.state).toBe("text_read");
  expect(workbook.state === "text_read" ? workbook.text.split("\n")[0] : "").toBe("Package,Description,Estimated quantity,Unit,Required on site,Depends on");
  expect(workbook.state === "text_read" ? workbook.text.split("\n")[1] : "").toBe(packageRows()[0]!.join(",").replace(/,$/, ""));

  const pdf = await readDocumentText(textPdf(specificationPages()));
  expect(pdf.state).toBe("text_read");
  expect(pdf.state === "text_read" ? pdf.text : "").toContain("Main-tie-main switchgear lineup");
  expect(pdf.state === "text_read" ? pdf.text : "").toContain("SECTION 26 13 00");

  expect((await readDocumentText(Buffer.from([0x00, 0x01, 0x02]))).state).toBe("unreadable");
  expect(documentMimeType(Buffer.from("plain,text", "utf8"))).toBe("text/plain");
  expect(documentMimeType(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
});

it("reads a date out of the words the document uses instead of insisting on one format", () => {
  expect(dateInQuote("Required on site 1 September 2028.")).toBe("2028-09-01");
  expect(dateInQuote("Deliver by Sept 1, 2028 at the latest")).toBe("2028-09-01");
  expect(dateInQuote("September 14, 2028")).toBe("2028-09-14");
  expect(dateInQuote("Required on site 2028-09-01")).toBe("2028-09-01");
  expect(dateInQuote("31 February 2028")).toBeNull();
  expect(dateInQuote("Required in week 48")).toBeNull();
  expect(weekInQuote("Required in week 48")).toBe(48);
  expect(weekInQuote("Week 56, before energization")).toBe(56);
  expect(weekInQuote("week 999")).toBeNull();
});

it("takes a prose or week-only need-by from its quote and refuses a contradicting value", () => {
  const text = [
    "Structural steel required on site 1 September 2028.",
    "Switchgear required in week 56.",
  ].join("\n");
  const reading = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [
      { label: "Structural steel", code: "steel", scope: null, quantity: null,
        need_by: { line: 1, quote: "Structural steel required on site 1 September 2028.", date: "2028-09-01", week: null },
        depends_on: null, readiness: null },
      { label: "Electrical switchgear", code: "switchgear", scope: null, quantity: null,
        need_by: { line: 2, quote: "Switchgear required in week 56.", week: 56 },
        depends_on: null, readiness: null },
    ],
    information_needed: [],
  }), text.split("\n"));
  expect(reading.packages[0]!.needBy).toMatchObject({ date: "2028-09-01", week: null });
  expect(reading.packages[1]!.needBy).toMatchObject({ date: null, week: 56 });

  const conflicting = () => validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: null, quantity: null,
      need_by: { line: 1, quote: "Structural steel required on site 1 September 2028.", date: "2028-10-01" },
      depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  // A date the quote contradicts is never stored, but the package it sits on still is.
  expect(conflicting().packages[0]).toMatchObject({ code: "steel", needBy: null });
  expect(conflicting().dropped?.join(" ")).toMatch(/not the date in its quote/);

  const wrongWeek = () => validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Electrical switchgear", code: "switchgear", scope: null, quantity: null,
      need_by: { line: 2, quote: "Switchgear required in week 56.", week: 52 },
      depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(wrongWeek().packages[0]).toMatchObject({ code: "switchgear", needBy: null });
  expect(wrongWeek().dropped?.join(" ")).toMatch(/week in its quote/);
});

it("accepts the date the model means when its quoted row carries more than one date", () => {
  const row = "package,steel,Structural steel framing,Phase 1-2,,,16,2027-04-19,48,2027-11-29,62,,After approved shop drawings";
  const header = "row_type,id,name,phase,project_week,date,procurement_start_week,procurement_start_date,required_on_site_week,required_on_site_date,install_complete_week,depends_on,lead_basis";
  const text = [header, row].join("\n");
  const read = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: null, quantity: null,
      need_by: { line: 2, quote: row, date: "2027-11-29", week: 48 }, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(read.packages[0]!.needBy).toMatchObject({ date: "2027-11-29", week: 48 });
  const wrongDate = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: null, quantity: null,
      need_by: { line: 2, quote: row, date: "2027-12-01", week: 48 }, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(wrongDate.packages[0]!.needBy).toBeNull();
  expect(wrongDate.dropped?.join(" ")).toMatch(/not the date in its quote/);
  // Without a header or a sentence that calls the required-on-site figure a week, a bare 48 is only a number.
  const bare = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: null, quantity: null,
      need_by: { line: 1, quote: row, date: "2027-11-29", week: 48 }, depends_on: null, readiness: null }],
    information_needed: [],
  }), [row]);
  expect(bare.packages[0]!.needBy).toMatchObject({ date: "2027-11-29", week: null });
});

it("resolves several dates by what the words say, and flags what it cannot resolve", () => {
  const text = [
    "Notice to proceed 2027-01-04; structural steel required on site 2027-11-29.",
    "Milestones: 2027-04-19 design development; 2027-09-20 switchgear.",
  ].join("\n");
  const reading = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null,
      start_date: { line: 1, quote: "Notice to proceed 2027-01-04; structural steel required on site 2027-11-29." } },
    packages: [
      { label: "Structural steel", code: "steel", scope: null, quantity: null,
        need_by: { line: 1, quote: "Notice to proceed 2027-01-04; structural steel required on site 2027-11-29." },
        depends_on: null, readiness: null },
      { label: "Electrical switchgear", code: "switchgear", scope: null, quantity: null,
        need_by: { line: 2, quote: "Milestones: 2027-04-19 design development; 2027-09-20 switchgear." },
        depends_on: null, readiness: null },
    ],
    information_needed: [],
  }), text.split("\n"));
  // The words decide: "start" belongs to the notice to proceed, "required … on site" to the steel.
  expect(reading.project.startDate?.date).toBe("2027-01-04");
  expect(reading.packages[0]!.needBy).toMatchObject({ date: "2027-11-29", ambiguous: false });
  // Two dates and no word to tell them apart: nothing is picked.
  expect(reading.packages[1]!.needBy).toMatchObject({ date: null, ambiguous: true });
  expect(reading.informationNeeded.join(" ")).not.toContain("project start");
});

it("does not read a bare site or deliver word as a required-on-site date", () => {
  const text = "Site handover 2027-03-01; switchgear milestone 2027-09-20.";
  const reading = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Electrical switchgear", code: "switchgear", scope: null, quantity: null,
      need_by: { line: 1, quote: text }, depends_on: null, readiness: null }],
    information_needed: [],
  }), [text]);
  // Neither date is described as required on site, so nothing is chosen and the package is flagged.
  expect(reading.packages[0]!.needBy).toMatchObject({ date: null, ambiguous: true });
  expect(dateByHint(text, "need_by")).toBeNull();
  expect(dateByHint("Structural steel required on site 2027-11-29; design review 2027-04-19", "need_by"))
    .toBe("2027-11-29");
});

it("stores a reading the model filled with ten notes and an ambiguous start date", () => {
  const text = "Handover 2027-03-01 and handover 2027-09-20.";
  const notes = Array.from({ length: 10 }, (_, index) => `Missing fact ${index + 1} for this package.`);
  const reading = validateReading(envelope({
    document_type: "program",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null,
      start_date: { line: 1, quote: text } },
    packages: [], information_needed: notes,
  }), [text]);
  // The validator appends one note of its own, so the stored shape accepts eleven of them.
  expect(reading.informationNeeded).toHaveLength(11);
  expect(() => storedReadingSchema.parse(reading)).not.toThrow();
});

it("accepts a reading whose every quote is in the document", () => {
  const text = schematicNarrative();
  const steel = cited(text, "The steel package is approximately");
  const quantity = cited(text, "2,700 short tons including connection material");
  const qty = /2,700/.test(quantity.quote) ? quantity : steel;
  const scope = cited(text, "The gravity frame is ordinary moment frames");
  const reading = validateReading(envelope({
    document_type: "schematic",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{
      label: "Structural steel", code: "structural-steel", scope,
      quantity: { line: qty.line, quote: "approximately 2,700 short tons", value: 2700, unit: "short tons" },
      need_by: null, depends_on: null, readiness: null,
    }],
    information_needed: ["The mill order is not released."],
  }), text.split("\n"));
  expect(reading.documentType).toBe("schematic");
  expect(reading.documentType in documentTypeLabels).toBe(true);
  expect(reading.packages[0]).toMatchObject({ code: "structural_steel", label: "Structural steel" });
  expect(reading.packages[0]!.quantity).toMatchObject({ value: 2700, unit: "short tons" });
  expect(reading.informationNeeded).toEqual(["The mill order is not released."]);
});

it("keeps an extracted value only when the quote contains it", () => {
  const text = schematicNarrative();
  const scope = cited(text, "The gravity frame is ordinary moment frames");
  const read = (value: string) => validateReading(envelope({
    document_type: "schematic",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: { ...scope, text: value },
      quantity: null, need_by: null, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(read("ordinary moment frames").packages[0]!.scope).toMatchObject({ text: "ordinary moment frames" });
  expect(read("moment frames").packages[0]!.scope!.text).toBe("moment frames");
  const invented = read("post-tensioned slab");
  expect(invented.packages[0]).toMatchObject({ code: "steel", scope: null });
  expect(invented.dropped?.join(" ")).toMatch(/text for Structural steel scope is not in its quote/);
});

it("drops a fact that cites text the document does not contain and refuses a reading with nothing left", () => {
  const text = schematicNarrative();
  const scope = cited(text, "The gravity frame is ordinary moment frames");
  const none = { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null };
  const invented = validateReading(envelope({
    document_type: "schematic", project: none,
    packages: [{ label: "Structural steel", code: "steel", scope: { line: scope.line, quote: "48-week mill lead time" },
      quantity: null, need_by: null, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(invented.packages[0]).toMatchObject({ code: "steel", scope: null });
  expect(invented.dropped?.join(" ")).toMatch(/quote for Structural steel scope is not in the document/);
  expect(() => validateReading(envelope({
    document_type: "schematic", project: { ...none, name: { line: scope.line, quote: "A project that is not here" } },
    packages: [], information_needed: [],
  }), text.split("\n"))).toThrow(ReadingRefused);
});

it("drops a quantity or date that is not the number or date in its quote", () => {
  const text = schematicNarrative();
  const scope = cited(text, "The steel package is approximately");
  const wrongQuantity = validateReading(envelope({
    document_type: "schematic",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope,
      quantity: { line: scope.line, quote: "approximately 2,700 short tons", value: 2600, unit: "short tons" },
      need_by: null, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(wrongQuantity.packages[0]).toMatchObject({ code: "steel", quantity: null });
  expect(wrongQuantity.dropped?.join(" ")).toMatch(/quantity/);

  const wrongDate = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null,
      start_date: { line: cited(text, "Issued:").line, quote: "Issued: 2027-02-19", date: "2027-02-19" } },
    packages: [{ label: "Roofing", code: "roofing", scope: cited(text, "The roof is a protected membrane assembly"),
      quantity: null, need_by: { line: cited(text, "Issued:").line, quote: "Issued: 2027-02-19", date: "2027-03-01" },
      depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"));
  expect(wrongDate.packages[0]).toMatchObject({ code: "roofing", needBy: null });
  expect(wrongDate.dropped?.join(" ")).toMatch(/need-by/);
});

it("keeps the first of a package named twice and says the second was dropped", () => {
  const text = scheduleCsv();
  const scope = cited(text, "Structural steel required on site");
  const twice = validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [
      { label: "Structural steel", code: "steel", scope, quantity: null, need_by: null, depends_on: null, readiness: null },
      { label: "Steel again", code: "steel", scope, quantity: null, need_by: null, depends_on: null, readiness: null },
    ],
    information_needed: [],
  }), text.split("\n"));
  expect(twice.packages.map((item) => item.label)).toEqual(["Structural steel"]);
  expect(twice.dropped?.join(" ")).toMatch(/steel named twice/);
  expect(packageCode("Structural steel")).toBe("structural_steel");
  expect(packageCode("26 05 19")).toBe("p_26_05_19");
  expect(packageCode("???")).toBeNull();
});

const plain = (at: { line: number; quote: string }) => ({ ...at, text: null });
const plainDate = (at: { line: number; quote: string; date: string }) => ({ ...at, text: null });

function reading(documentType: "schematic" | "schedule", packages: ReturnType<typeof validateReading>["packages"],
  startDate: { line: number; quote: string; text: null; date: string } | null = null) {
  return { model: "claude-haiku-4-5", documentType, project: { name: null, jobReference: null, location: null,
    owner: null, architect: null, startDate }, packages, informationNeeded: [] };
}

it("merges documents into one register and flags a disagreement instead of picking a side", () => {
  const narrative = schematicNarrative();
  const schedule = scheduleCsv();
  const scope = cited(narrative, "The steel package is approximately");
  const scheduleRow = cited(schedule, "Structural steel required on site");
  const documents: ReadDocument[] = [
    { id: "doc-1", filename: "narrative.md", reading: reading("schematic", [{
      code: "steel", label: "Structural steel", scope: plain(cited(narrative, "The gravity frame is ordinary moment frames")),
      quantity: { value: 2700, unit: "short tons", ...plain(scope) }, needBy: null, dependsOn: null, readiness: null,
    }]) },
    { id: "doc-2", filename: "schedule.csv", reading: reading("schedule", [{
      code: "steel", label: "Structural steel", scope: null,
      quantity: { value: 2650, unit: "short tons", ...plain(scope) },
      needBy: { date: "2027-11-29", week: null, ambiguous: false, ...plain({ line: scheduleRow.line, quote: "Structural steel required on site,2027-11-29" }) },
      dependsOn: null, readiness: null,
    }], plainDate({ line: cited(schedule, "Notice to proceed").line, quote: "Notice to proceed,2027-01-04", date: summitStart })) },
  ];
  const merged = mergeReadings(documents, [], [{ id: "doc-3", filename: "schedule-appendix.pdf" }]);
  expect(merged.startDate.state).toBe("supported");
  const steel = merged.packages.find((pkg) => pkg.code === "steel")!;
  expect(steel.scope.state).toBe("supported");
  expect(steel.quantity.state).toBe("conflicting");
  // Both quantities are kept; the schedule answers first because a schedule states what is bought,
  // and the narrative that disagrees with it follows.
  expect(steel.quantity.state === "conflicting" ? steel.quantity.alternatives.map((item) => item.value.value) : [])
    .toEqual([2650, 2700]);
  expect(steel.needBy.state === "supported" ? steel.needBy.value.week : null).toBe(48);
  expect(steel.ambiguities).toContain("Documents disagree about the quantity.");
  expect(merged.informationNeeded.map((item) => item.text))
    .toContain("Structural steel: the documents state no design readiness.");
  expect(merged.informationNeeded.map((item) => item.text)).toContain("Not read yet: read the documents to classify them and propose packages.");
});

it("leaves weeks empty when no document cites a project start date", () => {
  const schedule = scheduleCsv();
  const scheduleRow = cited(schedule, "Structural steel required on site");
  const merged = mergeReadings([{ id: "doc-2", filename: "schedule.csv", reading: reading("schedule", [{
    code: "steel", label: "Structural steel", scope: null, quantity: null,
    needBy: { date: "2027-11-29", week: null, ambiguous: false, ...plain({ line: scheduleRow.line, quote: "Structural steel required on site,2027-11-29" }) },
    dependsOn: null, readiness: null,
  }]) }]);
  const steel = merged.packages[0]!;
  expect(steel.needBy.state === "supported" ? steel.needBy.value.week : null).toBeNull();
  expect(merged.ambiguities).toContain("No project start date is cited, so need-by dates stay calendar dates and no project week is calculated.");
});
