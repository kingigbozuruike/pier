import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CSV_LIMITS, parseCsv } from "../../src/server/takeoff/csv";
import {
  findLookAlikes,
  isBlankRow,
  lineIssues,
  normalizeRow,
  normalizedLineIssues,
  parseQuantity,
  rowShapeOf,
  suggestMapping,
  validateMapping,
} from "../../src/server/takeoff/lines";

const fixture = readFileSync("tests/fixtures/takeoff-synthetic.csv");
const csv = (text: string) => parseCsv(Buffer.from(text, "utf8"));
const fileError = (text: string | Buffer) => {
  try {
    parseCsv(typeof text === "string" ? Buffer.from(text, "utf8") : text);
  } catch (error) {
    return (error as { fieldErrors: { file: string } }).fieldErrors.file;
  }
  throw new Error("expected a file error");
};

describe("parseCsv", () => {
  it("keeps every row of the synthetic takeoff with its source row number", () => {
    const parsed = parseCsv(fixture);
    expect(parsed.delimiter).toBe(",");
    expect(parsed.header).toEqual(["Item", "Description", "Spec", "Qty", "UOM", "Notes"]);
    expect(parsed.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    // Quoted comma and escaped quotes stay inside one cell.
    expect(parsed.rows[0]!.cells[1]).toBe("Rebar #5, grade 60");
    expect(parsed.rows[4]!.cells[1]).toBe('Form release agent "low VOC"');
    // Identical-looking rows are both kept.
    expect(parsed.rows[1]!.cells.slice(0, 5)).toEqual(parsed.rows[2]!.cells.slice(0, 5));
    expect(isBlankRow(parsed.rows[5]!.cells)).toBe(true);
  });

  it("handles BOM, CRLF, semicolons, tabs and newlines inside quotes", () => {
    expect(csv("\ufeffa,b\r\n1,2\r\n").rows).toEqual([{ rowNumber: 2, cells: ["1", "2"] }]);
    expect(csv("a;b\n1,5;2\n")).toMatchObject({ delimiter: ";", rows: [{ cells: ["1,5", "2"] }] });
    expect(csv("a\tb\n1\t2")).toMatchObject({ delimiter: "\t", rows: [{ cells: ["1", "2"] }] });
    expect(csv('a,b\n"line 1\nline 2",2\n').rows[0]!.cells[0]).toBe("line 1\nline 2");
  });

  it("does not evaluate or alter formula-looking cells", () => {
    expect(csv("a,b\n=1+1,@SUM(A1)\n").rows[0]!.cells).toEqual(["=1+1", "@SUM(A1)"]);
  });

  it("rejects malformed and oversized input with a reason", () => {
    expect(fileError(Buffer.from([0x61, 0x2c, 0x62, 0x0a, 0xff, 0xfe]))).toMatch(/UTF-8/);
    expect(fileError("a,b\n")).toMatch(/no rows/);
    expect(fileError("\n1,2\n")).toMatch(/column headings/);
    expect(fileError('a,b\n"open,2\n')).toMatch(/open quote/);
    expect(fileError('a,b\n1"x,2\n')).toMatch(/stray quote/);
    expect(fileError('a,b\n"x"y,2\n')).toMatch(/after a closing quote/);
    expect(fileError(`a\n${"x".repeat(CSV_LIMITS.maxCellChars + 1)}\n`)).toMatch(/longer than/);
    expect(fileError(`a\n${"1\n".repeat(CSV_LIMITS.maxRows + 1)}`)).toMatch(/more than 5000 rows/);
    expect(fileError(`${Array(CSV_LIMITS.maxColumns + 1).fill("h").join(",")}\n1\n`)).toMatch(/columns/);
  });
});

describe("mapping and normalization", () => {
  const parsed = parseCsv(fixture);
  const mapping = suggestMapping(parsed.header);

  it("suggests the expected mapping for the synthetic headings", () => {
    expect(mapping).toEqual({ itemRef: 0, description: 1, spec: 2, quantity: 3, unit: 4, notes: 5 });
    expect(validateMapping(mapping, parsed.header.length)).toBeNull();
  });

  it("requires description, quantity and unit, and one field per column", () => {
    expect(validateMapping({ ...mapping, quantity: null }, 6)).toHaveProperty("quantity");
    expect(validateMapping({ ...mapping, unit: 1 }, 6)).toHaveProperty("unit");
    expect(validateMapping({ ...mapping, notes: 9 }, 6)).toHaveProperty("notes");
  });

  it("keeps raw values and flags rows that are not complete", () => {
    const lines = parsed.rows.map((r) => normalizeRow(r.cells, mapping, rowShapeOf(parsed.header, parsed.rows)));
    expect(lines[0]).toMatchObject({ description: "Rebar #5, grade 60", quantity: "1200", unit: "LF" });
    expect(lineIssues({ ...lines[0]!, rawQuantity: lines[0]!.raw.quantity })).toEqual([]);
    // Invalid quantity: raw text kept, normalized value empty, reason names the source value.
    expect(lines[3]!.raw.quantity).toBe("twelve");
    expect(lines[3]!.quantity).toBeNull();
    expect(lineIssues({ ...lines[3]!, rawQuantity: lines[3]!.raw.quantity })[0]).toMatch(/plain positive number.*"twelve"/);
    expect(lineIssues({ ...lines[6]!, rawUnit: lines[6]!.raw.unit })).toEqual(["Unit is missing"]);
  });

  it("accepts only plain positive decimals with up to six places, without rounding", () => {
    expect(parseQuantity(" 12.500000 ")).toEqual({ value: "12.500000" });
    expect(parseQuantity("0.000001")).toEqual({ value: "0.000001" });
    for (const bad of ["", "0", "0.0", "-1", "1,200", "1e3", "12.1234567", "12 EA", "=1+1", ".5", "5."]) {
      expect(parseQuantity(bad)).toHaveProperty("error");
    }
  });

  it("warns about look-alike lines without merging them", () => {
    const lines = parsed.rows
      .map((r) => normalizeRow(r.cells, mapping, rowShapeOf(parsed.header, parsed.rows)))
      .map((l, i) => ({ ...l, id: `line-${i + 1}`, position: i + 1 }));
    const lookAlikes = findLookAlikes(lines);
    expect(lookAlikes.get("line-2")).toEqual({ count: 1, positions: [3] });
    expect(lookAlikes.get("line-3")).toEqual({ count: 1, positions: [2] });
    expect(lookAlikes.size).toBe(2);
  });

  it("lists only the first few look-alikes of a large group and counts the rest", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => ({
      id: `l${i + 1}`,
      position: i + 1,
      itemRef: null,
      description: "Anchor bolt",
      spec: null,
      unit: "EA",
    }));
    const lookAlikes = findLookAlikes(lines);
    expect(lookAlikes.get("l1")).toEqual({ count: 4999, positions: [2, 3, 4, 5, 6] });
    expect(lookAlikes.get("l5000")).toEqual({ count: 4999, positions: [1, 2, 3, 4, 5] });
  });

  it("flags a row wider than the rest of its file, even when the overflow cell is empty", () => {
    const shapeIssues = (text: string) => {
      const csv = parseCsv(Buffer.from(text));
      const map = suggestMapping(csv.header);
      const shape = rowShapeOf(csv.header, csv.rows);
      return csv.rows.map((r) => normalizeRow(r.cells, map, shape).shapeIssue);
    };
    // "1,000" shifts FT into Notes and the empty Notes past the headings.
    expect(shapeIssues("Description,Quantity,Unit,Notes\nTHHN wire,1,000,FT,\nConduit,10,EA,ok\n")).toEqual([
      expect.stringMatching(/^Row has 5 cells under 4 headings, so values may have shifted columns\. Check/),
      null,
    ]);
    // A trailing delimiter on every row is the file's format, not a shift...
    expect(shapeIssues("Description,Quantity,Unit\nConduit,10,EA,\nBox,5,EA,\n")).toEqual([null, null]);
    // ...but a row wider than those rows is still flagged.
    expect(shapeIssues("Description,Quantity,Unit,Notes\nConduit,10,EA,ok,\nTHHN wire,1,000,FT,,\n")).toEqual([
      null,
      expect.stringMatching(/Row has 6 cells under 4 headings/),
    ]);
    // One row cannot establish a format.
    expect(shapeIssues("Description,Quantity,Unit\nConduit,10,EA,\n")).toEqual([expect.stringMatching(/4 cells under 3 headings/)]);
  });

  it("keeps a line out of scope when an optional value was too long to import", () => {
    const mapping = { itemRef: null, description: 0, spec: 1, quantity: 2, unit: 3, notes: null };
    const line = normalizeRow(["Pipe", "s".repeat(1001), "1", "EA"], mapping, { headerWidth: 4, maxWidth: 4 });
    expect(line.spec).toBeNull();
    expect(normalizedLineIssues(line)).toEqual([expect.stringMatching(/Specification in the file is over 1000 characters/)]);
    expect(normalizedLineIssues(normalizeRow(["Pipe", "ASTM", "1", "EA"], mapping, { headerWidth: 4, maxWidth: 4 }))).toEqual([]);
  });
});
