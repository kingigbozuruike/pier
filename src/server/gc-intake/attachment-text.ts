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
  | { state: "text_read"; text: string; textSha256: string; truncated: boolean }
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
  // A hostile or broken file must not hold the request open: the parse gets a hard wall-clock budget
  // and the document is destroyed when it runs out, so nothing keeps rendering in the background.
  let cancelled = false;
  let cancel: (() => void) | null = null;
  const timer = setTimeout(() => { cancelled = true; cancel?.(); }, 20_000);
  timer.unref?.();
  try {
    return await Promise.race([
      pdfParse(bytes, (stop) => { cancel = stop; }, () => cancelled),
      new Promise<null>((resolve) => { timer.unref?.(); setTimeout(() => resolve(null), 20_000).unref?.(); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function pdfParse(bytes: Buffer, onTask: (cancel: () => void) => void,
  cancelled: () => boolean): Promise<string | null> {
  if (bytes.length > maxPdfBytes || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !/%%EOF\s*$/.test(bytes.subarray(-32).toString("latin1"))) return null;
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdfRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  const task = getDocument({
    data: Uint8Array.from(bytes), stopAtErrors: true, disableFontFace: true, enableXfa: false,
    useWorkerFetch: false, standardFontDataUrl: join(pdfRoot, "standard_fonts") + sep,
  });
  onTask(() => { void task.destroy().catch(() => undefined); });
  try {
    const pdf = await task.promise;
    if (cancelled()) return null;
    if (pdf.numPages < 1 || pdf.numPages > 20) return null;
    let text = "";
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      if (cancelled()) return null;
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
/** The only two archive members this reader ever opens, and the most it will inflate in total. */
const sheetMembers = ["xl/sharedStrings.xml", "xl/worksheets/sheet1.xml"] as const;
const maxInflatedBytes = 4 * 1024 * 1024;

/**
 * Read the two workbook members out of a zip archive, and nothing else. Only entries named in
 * `sheetMembers` are ever inflated, and their inflated bytes together are capped, so a small
 * archive cannot expand into unbounded work. Duplicate member names or two central-directory
 * records pointing at one local header are refused.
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
  const names = new Set<string>();
  const offsets = new Set<number>();
  let inflated = 0;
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
    cursor += 46 + nameLength + extraLength + commentLength;
    if (names.has(name) || offsets.has(local)) return null;
    names.add(name);
    offsets.add(local);
    if (!(sheetMembers as readonly string[]).includes(name)) continue;
    if (compressed > maxInflatedBytes || size > maxInflatedBytes) return null;
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) return null;
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(start, start + compressed);
    if (raw.length !== compressed) return null;
    if (method === 0) {
      entries.set(name, raw);
      inflated += raw.length;
    } else if (method === 8) {
      const room = maxInflatedBytes - inflated;
      if (room < 1 || size > room) return null;
      try { entries.set(name, inflateRawSync(raw, { maxOutputLength: room })); } catch { return null; }
      inflated += size;
    } else return null;
    if (inflated > maxInflatedBytes) return null;
  }
  return entries;
}


/** The most XML this reader will scan. */
const maxXmlBytes = 1024 * 1024;

interface XmlElement { attributes: string; inner: string }

/**
 * Walk `<tag ...>…</tag>` elements linearly: the next opening tag with `indexOf`, then its own
 * closing tag from there. No nested quantifiers over the whole document, so a pathological file
 * costs a single pass and is refused once it passes the byte bound.
 */
function elements(xml: string, tag: string, limit = 4000): XmlElement[] {
  const out: XmlElement[] = [];
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let index = 0;
  while (out.length < limit) {
    const start = xml.indexOf(open, index);
    if (start < 0) break;
    const tagEnd = xml.indexOf(">", start);
    if (tagEnd < 0) break;
    // `<c r="B1" s="2"/>` is a complete, empty element; scanning on for `</c>` would swallow the
    // next real cell and shift every column after it.
    if (xml[tagEnd - 1] === "/") {
      out.push({ attributes: xml.slice(start + open.length, tagEnd - 1), inner: "" });
      index = tagEnd + 1;
      continue;
    }
    const end = xml.indexOf(close, tagEnd);
    if (end < 0) break;
    out.push({ attributes: xml.slice(start + open.length, tagEnd), inner: xml.slice(tagEnd + 1, end) });
    index = end + close.length;
  }
  return out;
}

const decodeXml = (value: string) => value
  .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"")
  .replaceAll("&apos;", "'").replaceAll("&#39;", "'").replaceAll("&amp;", "&");

const allText = (xml: string) => elements(xml, "t").map(({ inner }) => decodeXml(inner)).join("");

function sheetText(bytes: Buffer): string | null {
  const entries = zipEntries(bytes);
  if (!entries) return null;
  const shared = entries.get("xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const sheet = entries.get("xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!sheet || shared.length > maxXmlBytes || sheet.length > maxXmlBytes) return null;
  const strings = elements(shared, "si").map(({ inner }) => allText(inner));
  if (strings.length > 2000) return null;
  const rows: string[] = [];
  for (const row of elements(sheet, "row")) {
    const cellsHere: string[] = [];
    for (const cell of elements(row.inner, "c")) {
      const type = /t="(\w+)"/.exec(cell.attributes)?.[1];
      const value = elements(cell.inner, "v")[0]?.inner;
      const inline = elements(cell.inner, "is")[0];
      if (type === "inlineStr" && inline) cellsHere.push(allText(inline.inner));
      else if (value === undefined) cellsHere.push("");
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
  return { state: "text_read", text: bounded, truncated: text.length > bounded.length,
    textSha256: createHash("sha256").update(Buffer.from(bounded, "utf8")).digest("hex") };
}
