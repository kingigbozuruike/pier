import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";
import { inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";

/**
 * Deterministic attachment text reading for the live intake. Nothing here interprets, summarises or
 * completes a document: it extracts the text a person could read and reports why it could not. The
 * one metered interpretation still runs over the message body only, so an attachment never becomes
 * a model-derived fact.
 *
 * Bounds: 2 MiB per file (already enforced on the provider read), 32 768 characters of extracted
 * text, and one page-limited parse for a PDF.
 */
export const attachmentMaxText = 32_768;
const maxPdfBytes = 2 * 1024 * 1024;
const textKinds = ["text/plain", "text/csv", "text/markdown", "text/tab-separated-values"];
const pdfKind = "application/pdf";
const sheetKind = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type AttachmentRead =
  | { state: "text_read"; text: string; textSha256: string }
  | { state: "unsupported_type" | "unreadable"; reason: string };

const unreadable = (reason: string): AttachmentRead => ({ state: "unreadable", reason });
const unsupported = (mimeType: string): AttachmentRead =>
  ({ state: "unsupported_type", reason: `No text can be read from ${mimeType || "this file type"}` });

const printable = (text: string) => text.trim().length > 0 && ![...text].some((char) => {
  const code = char.charCodeAt(0);
  return (code < 32 && char !== "\n" && char !== "\t" && char !== "\r") || code === 127;
});

function textOf(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
    return printable(text) ? text : null;
  } catch {
    return null;
  }
}

/**
 * A PDF is read page by page with the same renderer the quote path uses, stopping at the first
 * page that pushes the text past the bound. Anything the renderer refuses is reported, not guessed.
 */
async function pdfText(bytes: Buffer): Promise<string | null> {
  if (bytes.length > maxPdfBytes || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !/%%EOF\s*$/.test(bytes.subarray(-32).toString("latin1"))) return null;
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const task = getDocument({
    data: Uint8Array.from(bytes), stopAtErrors: true, disableFontFace: true, enableXfa: false,
    useWorkerFetch: false, standardFontDataUrl: join(pdfRoot, "standard_fonts") + sep,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages < 1 || pdf.numPages > 20) return null;
    let text = "";
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const reader = page.streamTextContent().getReader();
      try {
        for (let lastY: number | undefined;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (!("str" in item)) continue;
            const y = item.transform[5];
            if (lastY !== undefined && y !== lastY && !text.endsWith("\n")) text += "\n";
            text += item.str + (item.hasEOL ? "\n" : "");
            if (text.length > attachmentMaxText) return null;
            lastY = y;
          }
        }
      } finally {
        await reader.cancel();
      }
      if (!text.endsWith("\n")) text += "\n";
    }
    return printable(text) ? text : null;
  } catch {
    return null;
  } finally {
    await task.destroy();
  }
}

/**
 * A workbook is a zip archive of XML. Rather than pull in a spreadsheet library for the pilot, this
 * reads only the shared string table and the first worksheet's cells, in sheet order, and refuses
 * anything abnormal (an encrypted or compressed entry it cannot inflate, more than 200 entries,
 * a cell value past the bound). A value the reader cannot place is left out; nothing is inferred.
 */
function zipEntries(bytes: Buffer): Map<string, Buffer> | null {
  const entries = new Map<string, Buffer>();
  let eocd = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
    if (bytes.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) return null;
  const count = bytes.readUInt16LE(eocd + 10);
  if (count < 1 || count > 200) return null;
  let cursor = bytes.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) return null;
    const method = bytes.readUInt16LE(cursor + 10);
    const compressed = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const local = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    if (compressed > 8 * 1024 * 1024 || size > 8 * 1024 * 1024) return null;
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) return null;
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(start, start + compressed);
    if (raw.length !== compressed) return null;
    if (method === 0) entries.set(name, raw);
    else if (method === 8) {
      try { entries.set(name, inflateRawSync(raw, { maxOutputLength: 8 * 1024 * 1024 })); } catch { return null; }
    } else return null;
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const decodeXml = (value: string) => value
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"")
  .replaceAll("&apos;", "'").replaceAll("&#39;", "'").replaceAll("&amp;", "&");

function sheetText(bytes: Buffer): string | null {
  const entries = zipEntries(bytes);
  if (!entries) return null;
  const shared = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const strings: string[] = [];
  for (const match of shared.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    const text = [...match[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((item) => decodeXml(item[1]!)).join("");
    strings.push(text);
    if (strings.length > 2000) return null;
  }
  const sheet = entries.get("xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!sheet) return null;
  const rows: string[] = [];
  for (const row of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cellsHere: string[] = [];
    for (const cell of row[1]!.matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
      const inline = /t="inlineStr"/.test(cell[1]!);
      const type = /t="(\w+)"/.exec(cell[1]!)?.[1];
      const value = /<v>([\s\S]*?)<\/v>/.exec(cell[2]!)?.[1];
      const inlineText = /<is>([\s\S]*?)<\/is>/.exec(cell[2]!)?.[1];
      if (inline && inlineText) {
        cellsHere.push(decodeXml([...inlineText.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
          .map((item) => item[1]!).join("")));
      } else if (value === undefined) cellsHere.push("");
      else if (type === "s") cellsHere.push(strings[Number(value)] ?? "");
      else cellsHere.push(decodeXml(value));
      if (cellsHere.join(",").length > attachmentMaxText) return null;
    }
    rows.push(cellsHere.join(",").replace(/,+$/, ""));
    if (rows.join("\n").length > attachmentMaxText) return null;
    if (rows.length > 2000) return null;
  }
  const text = rows.filter((row) => row.trim().length > 0).join("\n");
  return printable(text) ? text : null;
}

/** Read what a person could read out of one attachment, and say so when that is nothing. */
export async function readAttachmentText(input: { mimeType: string; bytes: Buffer }): Promise<AttachmentRead> {
  const { mimeType, bytes } = input;
  if (!bytes.length) return unreadable("The file is empty");
  let text: string | null;
  if (textKinds.includes(mimeType)) text = textOf(bytes);
  else if (mimeType === pdfKind) text = await pdfText(bytes);
  else if (mimeType === sheetKind) text = sheetText(bytes);
  else return unsupported(mimeType);
  if (text === null) return unreadable(`No readable text in this ${mimeType} file`);
  const bounded = text.slice(0, attachmentMaxText);
  return { state: "text_read", text: bounded,
    textSha256: createHash("sha256").update(Buffer.from(bounded, "utf8")).digest("hex") };
}
