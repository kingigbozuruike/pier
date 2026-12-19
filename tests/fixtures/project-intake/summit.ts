import { deflateRawSync } from "node:zlib";

/**
 * A realistic Summit Office Development document set for the project-document intake: an owner
 * program, an architect's schematic narrative, a preliminary milestone schedule, a specification
 * excerpt and a package list workbook. Each file is several pages or dozens of lines long, with the
 * facts spread across prose and tables, because a four-line CSV would not exercise classification
 * or citation at all. The scenario is invented; the formats are the ones a GC receives.
 */
export const summitStart = "2027-01-04";

export function programMarkdown(): string {
  return [
    "# Summit Office Development — Owner program",
    "",
    "Owner: Breakwater Holdings",
    "Architect of record: Hollis & Park Architects",
    "Location: 2400 Summit Parkway, Boise, Idaho",
    "Notice to proceed: 2027-01-04",
    "Design phase: Schematic design",
    "",
    "## Purpose of this program",
    "",
    "This program sets the owner's requirements for a speculative office development on the Summit",
    "Parkway parcel. It is issued to the design team and the construction manager so that early",
    "procurement can start on the long-lead packages before construction documents are complete.",
    "",
    "## Building description",
    "",
    "The building is a six-storey office building of approximately 128,000 gross square feet over one",
    "level of below-grade parking. Ground floor retail is not part of this phase. The structural frame",
    "is structural steel with composite floor deck. The envelope is unitised curtain wall on the north",
    "and west elevations and punched glazing on the south and east elevations.",
    "",
    "Mechanical cooling is provided by a rooftop chilled-water plant serving fan-coil units throughout.",
    "The electrical service is a single 4,000-amp service at 480/277 volts with a main switchgear lineup",
    "in the ground-floor electrical room. The roof is a protected membrane assembly over metal deck.",
    "",
    "## Owner milestones",
    "",
    "The owner's occupancy target is the fourth quarter of 2028. The following milestones are fixed by",
    "the owner and may not be moved by the construction manager without written approval:",
    "",
    "- Structural steel complete and deck in place before the envelope begins.",
    "- Main switchgear energised before mechanical commissioning begins.",
    "- Rooftop cooling equipment set before the roof membrane is closed.",
    "",
    "## Procurement expectations",
    "",
    "The owner expects early trade engagement on structural steel, metal deck, electrical switchgear,",
    "rooftop cooling equipment and roofing. Budget pricing at schematic design is acceptable and must",
    "be identified as budgetary. No package may be purchased against a schematic design.",
    "",
    "## Information the owner will provide",
    "",
    "The owner will confirm the final occupancy date, the tenant fit-out scope and the allowance for",
    "tenant improvements before design development. The owner has not decided whether the parking level",
    "will include electric vehicle charging.",
    "",
  ].join("\n");
}

export function schematicNarrative(): string {
  return [
    "# Summit Office Development — Schematic design narrative",
    "",
    "Architect: Hollis & Park Architects",
    "Revision: Schematic set, 90%",
    "Issued: 2027-02-19",
    "",
    "## Structural",
    "",
    "The gravity frame is ordinary moment frames in both directions with a concrete core for lateral",
    "resistance. The steel package is approximately 2,700 short tons including connection material; this",
    "figure will change when the fabricator completes connection design. Composite deck is 3-inch normal",
    "weight concrete on 2-inch deck for the office floors and a heavier assembly at the mechanical penthouse.",
    "",
    "The structural design is at schematic stage. The mill order is not released and the fabricator has",
    "not been engaged. Column base plates and the crane plan for the mechanical penthouse remain open.",
    "",
    "## Envelope",
    "",
    "Curtain wall is unitised with 1-inch insulating glass units, low-e coating and a thermally broken",
    "frame. Punch windows are storefront systems with the same glazing make-up. The envelope trade should",
    "price both scopes and identify which shop drawing reviews fall in the schedule.",
    "",
    "## Mechanical",
    "",
    "The rooftop plant includes two air-cooled chillers with a combined capacity of 600 tons, primary",
    "variable-flow pumping and a roof-mounted cooling tower for the tenant condenser water loop. The",
    "mechanical narrative does not fix equipment dimensions; the selected chiller must fit the penthouse",
    "screen and the structural loading assumed in the structural narrative.",
    "",
    "## Electrical",
    "",
    "The service is 4,000 amps at 480/277 volts with a main-tie-main switchgear lineup, a 750 kVA",
    "transformer and distribution panels per floor. The utility coordination study is not complete, so",
    "the available fault current is unknown. Switchgear shall be specified under section 26 05 19.",
    "",
    "## Roofing",
    "",
    "The roof is a protected membrane assembly over metal deck with tapered insulation. The architect",
    "has not selected the membrane manufacturer, and the roof warranty requirement is still open.",
    "",
  ].join("\n");
}

export function scheduleCsv(): string {
  return [
    "Milestone,Planned date,Basis,Notes",
    `Notice to proceed,${summitStart},Contract,Owner baseline`,
    "Design development complete,2027-04-12,Design schedule,",
    "Structural steel required on site,2027-11-29,Owner milestone,Erection follows deck delivery",
    "Electrical switchgear required on site,2027-09-20,Owner milestone,Energise before commissioning",
    "Rooftop cooling equipment required on site,2027-11-01,Owner milestone,Set before roof membrane",
    "Roofing required on site,2027-12-13,Owner milestone,Close building before winter",
    "Substantial completion,2028-10-02,Owner target,",
    "",
  ].join("\n");
}

export function specificationPages(): string[] {
  return [
    [
      "SECTION 26 05 19 — LOW-VOLTAGE ELECTRICAL POWER CONDUCTORS AND CABLING",
      "",
      "PART 1 - GENERAL",
      "1.1 SUMMARY",
      "A. This Section includes building wire and cable, wiring connectors, and fire alarm cable.",
      "B. Related Sections include Section 26 05 26 for grounding and Section 26 24 16 for panelboards.",
      "",
      "1.2 SUBMITTALS",
      "A. Product data for each cable type.",
      "B. Manufacturer's installation instructions.",
      "",
      "PART 2 - PRODUCTS",
      "2.1 CONDUCTORS",
      "A. Copper conductors, stranded, THHN/THWN insulation, 600-volt rating.",
      "B. Minimum size 12 AWG for power and 14 AWG for control wiring.",
      "",
      "PART 3 - EXECUTION",
      "3.1 INSTALLATION",
      "A. Install conductors in raceways unless exposed work is approved by the Architect.",
    ].join("\n"),
    [
      "SECTION 26 24 16 — PANELBOARDS",
      "",
      "PART 1 - GENERAL",
      "1.1 SUMMARY",
      "A. Panelboards, overcurrent devices, and accessories for the Summit Office Development.",
      "",
      "1.2 QUALITY ASSURANCE",
      "A. Panelboards shall be listed and labelled by a nationally recognised testing laboratory.",
      "B. The main switchgear lineup is specified separately under Section 26 13 00.",
      "",
      "PART 2 - PRODUCTS",
      "2.1 PANELBOARDS",
      "A. Panelboards shall be dead-front, with copper bus and a minimum short-circuit rating of 42 kA",
      "symmetrical. The available fault current is not established by the utility study at this time.",
      "",
      "2.2 OVERCURRENT DEVICES",
      "A. Molded-case circuit breakers, bolt-on, with interrupting ratings matching the panelboard.",
      "",
      "PART 3 - EXECUTION",
      "3.1 INSTALLATION",
      "A. Mount panelboards plumb and at the heights shown on the electrical room elevations.",
    ].join("\n"),
    [
      "SECTION 26 13 00 — MEDIUM-VOLTAGE AND MAIN SWITCHGEAR",
      "",
      "PART 1 - GENERAL",
      "1.1 SUMMARY",
      "A. Main-tie-main switchgear lineup at 480/277 volts, 4,000 amps, with a 750 kVA transformer.",
      "B. Coordination study and arc flash study are furnished by the electrical contractor.",
      "",
      "1.2 DELIVERY AND STORAGE",
      "A. Deliver switchgear only after the electrical room is enclosed and dehumidified.",
      "B. Switchgear shall be stored indoors and energised only after acceptance testing.",
      "",
      "PART 2 - PRODUCTS",
      "2.1 SWITCHGEAR",
      "A. Switchgear shall be drawout construction with a minimum short-circuit rating of 65 kA.",
      "B. The utility coordination study is not complete, so the available fault current is unknown.",
      "C. Equipment shall carry a two-year warranty from the date of energisation.",
      "",
      "PART 3 - EXECUTION",
      "3.1 FIELD QUALITY CONTROL",
      "A. Provide acceptance testing by a qualified testing agency before energisation.",
    ].join("\n"),
  ];
}

export const packageHeaders = ["Package", "Description", "Estimated quantity", "Unit", "Required on site", "Depends on"];

export function packageRows(): string[][] {
  return [
    ["Structural steel", "Hot-rolled structural frame for six storeys", "2650", "short tons", "2027-11-29", ""],
    ["Metal deck", "Composite floor and roof deck", "148000", "square feet", "2027-10-18", "structural steel"],
    ["Cooling equipment", "Rooftop air-cooled chilled-water plant", "2", "chillers", "2027-11-01", "metal deck"],
    ["Electrical switchgear", "Main service switchgear and distribution", "1", "lineup", "2027-09-20", ""],
    ["Roofing", "Protected membrane roof assembly", "42000", "square feet", "2027-12-13", "metal deck"],
  ];
}

/** A stored (uncompressed) zip, which is all the workbook reader needs to see. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content, "utf8");
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(name, "utf8");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    locals.push(header, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += header.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

const escapeXml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The package list workbook, with the GC's own column names rather than Pier's six. */
export function packageWorkbook(): Buffer {
  const rows = [packageHeaders, ...packageRows()];
  const strings: string[] = [];
  const index = (value: string) => {
    const at = strings.indexOf(value);
    return at >= 0 ? at : strings.push(value) - 1;
  };
  const sheetRows = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((cell) =>
    /^\d+(?:\.\d+)?$/.test(cell) ? `<c><v>${cell}</v></c>` : `<c t="s"><v>${index(cell)}</v></c>`).join("")}</row>`);
  return zip({
    "xl/sharedStrings.xml": `<sst count="${strings.length}">${strings.map((value) => `<si><t>${escapeXml(value)}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${sheetRows.join("")}</sheetData></worksheet>`,
  });
}

/** A text PDF, one page per entry, using only simple Type1 text so the reader sees the words. */
export function textPdf(pages: string[]): Buffer {
  const pageIds = pages.map((_, index) => 4 + index * 2);
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  pages.forEach((page, index) => {
    const lines = page.split("\n").map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj`);
    const stream = `BT /F1 10 Tf 50 740 Td 13 TL ${lines.join(" T*\n")} ET\n`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${pageIds[index]! + 1} 0 R ` +
      `/Resources << /Font << /F1 3 0 R >> >> >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  });
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  return Buffer.from(pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

export function summitDocuments() {
  return [
    { filename: "summit-owner-program.md", bytes: Buffer.from(programMarkdown(), "utf8") },
    { filename: "summit-schematic-narrative.md", bytes: Buffer.from(schematicNarrative(), "utf8") },
    { filename: "summit-preliminary-schedule.csv", bytes: Buffer.from(scheduleCsv(), "utf8") },
    { filename: "summit-electrical-spec.pdf", bytes: textPdf(specificationPages()) },
    { filename: "summit-package-list.xlsx", bytes: packageWorkbook() },
  ];
}

/** The 1-based line a phrase sits on, for a model fixture that must cite a real line. */
export function lineOf(text: string, needle: string): { line: number; quote: string } {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.includes(needle));
  if (index < 0) throw new Error(`Fixture text does not contain ${needle}`);
  return { line: index + 1, quote: lines[index]! };
}
