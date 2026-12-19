import { deflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { readAttachmentText, attachmentMaxText } from "../../src/server/gc-intake/attachment-text";
import { readPackageTableFromSources } from "../../src/server/gc-intake/body-packages";

const bytes = (text: string) => Buffer.from(text, "utf8");

/** A stored (uncompressed) zip, which is all the workbook reader needs to see. */
function zip(files: Record<string, string>, deflate = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = bytes(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const nameBytes = bytes(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(raw.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    locals.push(header, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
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

const header = "package_code,project_name,job_reference,scope,need_by_week,depends_on";

it("reads a plain text or csv attachment exactly as written", async () => {
  const text = await readAttachmentText({ mimeType: "text/csv", bytes: bytes(`${header}\nsteel,Summit,SUM-104,Framing,48,`) });
  expect(text.state).toBe("text_read");
  expect(text.state === "text_read" ? text.text : "").toContain("steel,Summit,SUM-104,Framing,48,");
  expect(text.state === "text_read" ? text.textSha256 : "").toMatch(/^[a-f0-9]{64}$/);
});

it("refuses a file type it cannot read instead of guessing at it", async () => {
  const read = await readAttachmentText({ mimeType: "image/png", bytes: bytes("not really a png") });
  expect(read).toEqual({ state: "unsupported_type", reason: "No text can be read from image/png" });
});

it("reports an unreadable file rather than an empty one", async () => {
  await expect(readAttachmentText({ mimeType: "text/plain", bytes: Buffer.alloc(0) }))
    .resolves.toEqual({ state: "unreadable", reason: "The file is empty" });
  await expect(readAttachmentText({ mimeType: "application/pdf", bytes: bytes("not a pdf at all") }))
    .resolves.toMatchObject({ state: "unreadable" });
  await expect(readAttachmentText({ mimeType: "text/plain", bytes: Buffer.from([0x00, 0x41, 0x42]) }))
    .resolves.toMatchObject({ state: "unreadable" });
});

it("reads the first worksheet of a workbook in sheet order", async () => {
  const workbook = zip({
    "xl/sharedStrings.xml": "<sst><si><t>Summit Office Development</t></si><si><t>steel</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData>"
      + "<row><c t=\"s\"><v>1</v></c><c><v>48</v></c></row>"
      + "<row><c t=\"inlineStr\"><is><t>cooling</t></is></c><c><v>36</v></c></row>"
      + "</sheetData></worksheet>",
  });
  const read = await readAttachmentText({
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: workbook });
  expect(read.state).toBe("text_read");
  expect(read.state === "text_read" ? read.text.split("\n") : []).toEqual(["steel,48", "cooling,36"]);
});

it("reads a deflated workbook and leaves out what it cannot place", async () => {
  const workbook = zip({
    "xl/sharedStrings.xml": "<sst><si><t>switchgear</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData><row><c t=\"s\"><v>0</v></c><c/></row></sheetData></worksheet>",
  }, true);
  const read = await readAttachmentText({
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: workbook });
  expect(read.state).toBe("text_read");
  expect(read.state === "text_read" ? read.text : "").toBe("switchgear");
});

it("keeps the columns of a real worksheet with empty styled and inline cells", async () => {
  // A spreadsheet application writes self-closing cells for styled-but-empty positions, mixes shared
  // and inline strings, and leaves out cells it never used. Columns must still line up per row.
  const workbook = zip({
    "xl/sharedStrings.xml": "<sst count=\"2\"><si><t>steel</t></si><si><t>cooling</t></si></sst>",
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData>"
      + "<row r=\"1\"><c r=\"A1\" s=\"2\"/><c r=\"B1\" t=\"s\"><v>0</v></c><c r=\"C1\" s=\"2\"/>"
      + "<c r=\"D1\"><v>48</v></c></row>"
      + "<row r=\"2\"><c r=\"A2\" t=\"inlineStr\"><is><t>roofing</t></is></c><c r=\"B2\" s=\"2\"/>"
      + "<c r=\"C2\" t=\"s\"><v>1</v></c><c r=\"D2\"><v>44</v></c></row>"
      + "</sheetData></worksheet>",
  });
  const read = await readAttachmentText({
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: workbook });
  expect(read.state).toBe("text_read");
  expect(read.state === "text_read" ? read.text.split("\n") : []).toEqual([",steel,,48", "roofing,,cooling,44"]);
});

it("bounds the text it keeps", async () => {
  const long = await readAttachmentText({ mimeType: "text/plain", bytes: bytes("a".repeat(attachmentMaxText + 500)) });
  expect(long.state).toBe("text_read");
  expect(long.state === "text_read" ? long.text.length : 0).toBe(attachmentMaxText);
});

it("reads the one package table a message carries, whichever artifact holds it", () => {
  const fromAttachment = readPackageTableFromSources([
    { artifact: "Message body", text: "Fictional project note.\n\nSee the attached sheet." },
    { artifact: "Attachment packages.csv", text: `${header}\nsteel,Summit,SUM-104,Framing,48,` },
  ]);
  expect(fromAttachment).toMatchObject({ state: "found" });
  expect(fromAttachment).toMatchObject({ source: "Attachment packages.csv" });
  expect(fromAttachment.state === "found" ? fromAttachment.packages[0]!.location : "")
    .toBe("Attachment packages.csv · line 2");

  const twoTables = readPackageTableFromSources([
    { artifact: "Message body", text: `${header}\nsteel,Summit,SUM-104,Framing,48,` },
    { artifact: "Attachment packages.csv", text: `${header}\nroofing,Summit,SUM-104,Deck,44,steel` },
  ]);
  expect(twoTables).toEqual({ state: "not_read", reason: "Message body and Attachment packages.csv both carry a "
    + "package table. None is used: reject this intake or ask for one source with a single table." });

  const none = readPackageTableFromSources([
    { artifact: "Message body", text: "Fictional project note." },
    { artifact: "Attachment drawing.txt", text: "No rows here." },
  ]);
  expect(none).toEqual({ state: "not_read", reason: "Message body: No explicit package table in the message body" });
});
