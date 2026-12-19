import { expect, it } from "vitest";
import { documentMimeType, readDocumentText } from "../../src/server/project-intake/documents";
import { documentTypeLabels, packageCode, ReadingRefused, validateReading } from "../../src/server/project-intake/reading";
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

it("refuses a reading that cites text the document does not contain", () => {
  const text = schematicNarrative();
  const scope = cited(text, "The gravity frame is ordinary moment frames");
  expect(() => validateReading(envelope({
    document_type: "schematic",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope: { line: scope.line, quote: "48-week mill lead time" },
      quantity: null, need_by: null, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"))).toThrow(ReadingRefused);
});

it("refuses a quantity or date that is not the number or date in its quote", () => {
  const text = schematicNarrative();
  const scope = cited(text, "The steel package is approximately");
  expect(() => validateReading(envelope({
    document_type: "schematic",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [{ label: "Structural steel", code: "steel", scope,
      quantity: { line: scope.line, quote: "approximately 2,700 short tons", value: 2600, unit: "short tons" },
      need_by: null, depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"))).toThrow(/quantity/);

  expect(() => validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null,
      start_date: { line: cited(text, "Issued:").line, quote: "Issued: 2027-02-19", date: "2027-02-19" } },
    packages: [{ label: "Roofing", code: "roofing", scope: cited(text, "The roof is a protected membrane assembly"),
      quantity: null, need_by: { line: cited(text, "Issued:").line, quote: "Issued: 2027-02-19", date: "2027-03-01" },
      depends_on: null, readiness: null }],
    information_needed: [],
  }), text.split("\n"))).toThrow(/need-by/);
});

it("refuses a reading that names one package twice or invents a code it cannot key", () => {
  const text = scheduleCsv();
  const scope = cited(text, "Structural steel required on site");
  const twice = () => validateReading(envelope({
    document_type: "schedule",
    project: { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null },
    packages: [
      { label: "Structural steel", code: "steel", scope, quantity: null, need_by: null, depends_on: null, readiness: null },
      { label: "Steel again", code: "steel", scope, quantity: null, need_by: null, depends_on: null, readiness: null },
    ],
    information_needed: [],
  }), text.split("\n"));
  expect(twice).toThrow(/twice/);
  expect(packageCode("Structural steel")).toBe("structural_steel");
  expect(packageCode("26 05 19")).toBe("p_26_05_19");
  expect(packageCode("???")).toBeNull();
});

function reading(documentType: "schematic" | "schedule", packages: ReturnType<typeof validateReading>["packages"],
  startDate: { line: number; quote: string; date: string } | null = null) {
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
      code: "steel", label: "Structural steel", scope: cited(narrative, "The gravity frame is ordinary moment frames"),
      quantity: { value: 2700, unit: "short tons", ...scope }, needBy: null, dependsOn: null, readiness: null,
    }]) },
    { id: "doc-2", filename: "schedule.csv", reading: reading("schedule", [{
      code: "steel", label: "Structural steel", scope: null,
      quantity: { value: 2650, unit: "short tons", ...scope },
      needBy: { date: "2027-11-29", line: scheduleRow.line, quote: "Structural steel required on site,2027-11-29" },
      dependsOn: null, readiness: null,
    }], { line: cited(schedule, "Notice to proceed").line, quote: "Notice to proceed,2027-01-04", date: summitStart }) },
  ];
  const merged = mergeReadings(documents, [], [{ id: "doc-3", filename: "schedule-appendix.pdf" }]);
  expect(merged.startDate.state).toBe("supported");
  const steel = merged.packages.find((pkg) => pkg.code === "steel")!;
  expect(steel.scope.state).toBe("supported");
  expect(steel.quantity.state).toBe("conflicting");
  expect(steel.quantity.state === "conflicting" ? steel.quantity.alternatives.map((item) => item.value.value) : [])
    .toEqual([2700, 2650]);
  expect(steel.needBy.state === "supported" ? steel.needBy.value.week : null).toBe(48);
  expect(steel.ambiguities).toContain("Documents disagree about the quantity.");
  expect(merged.informationNeeded.map((item) => item.text)).toContain("Structural steel: design readiness is not stated.");
  expect(merged.informationNeeded.map((item) => item.text)).toContain("Not read yet: read the documents to classify them and propose packages.");
});

it("leaves weeks empty when no document cites a project start date", () => {
  const schedule = scheduleCsv();
  const scheduleRow = cited(schedule, "Structural steel required on site");
  const merged = mergeReadings([{ id: "doc-2", filename: "schedule.csv", reading: reading("schedule", [{
    code: "steel", label: "Structural steel", scope: null, quantity: null,
    needBy: { date: "2027-11-29", line: scheduleRow.line, quote: "Structural steel required on site,2027-11-29" },
    dependsOn: null, readiness: null,
  }]) }]);
  const steel = merged.packages[0]!;
  expect(steel.needBy.state === "supported" ? steel.needBy.value.week : null).toBeNull();
  expect(merged.ambiguities).toContain("No project start date is cited, so need-by dates stay calendar dates and no project week is calculated.");
});
