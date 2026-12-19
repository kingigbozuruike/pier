/**
 * A small, dependency-free text PDF writer for the demonstration document set. It draws base-14
 * fonts (Helvetica, Helvetica-Bold, Courier) with one text object per line, so the repository's own
 * PDF reader can extract what a person reads. It is deliberately narrow: no images, no embedded
 * fonts, no compression, ASCII only. Anything it cannot draw is refused rather than approximated.
 */

const pageWidth = 612;
const pageHeight = 792;
const margin = 54;
const contentWidth = pageWidth - margin * 2;
const bodyTop = 730;
const bodyBottom = 86;

type FontKey = "F1" | "F2" | "F3";

export type LineKind =
  | "title" | "subtitle" | "meta" | "heading" | "subheading" | "body" | "bullet" | "mono" | "spacer";

export interface DocumentLine {
  kind: LineKind;
  text?: string;
}

interface Style {
  font: FontKey;
  size: number;
  leading: number;
  spaceBefore: number;
  indent: number;
  marker: string;
}

const styles: Record<Exclude<LineKind, "spacer">, Style> = {
  title: { font: "F2", size: 17, leading: 22, spaceBefore: 0, indent: 0, marker: "" },
  subtitle: { font: "F2", size: 12.5, leading: 17, spaceBefore: 2, indent: 0, marker: "" },
  meta: { font: "F1", size: 8.5, leading: 12, spaceBefore: 1, indent: 0, marker: "" },
  heading: { font: "F2", size: 11.5, leading: 16, spaceBefore: 14, indent: 0, marker: "" },
  subheading: { font: "F2", size: 10, leading: 15, spaceBefore: 9, indent: 0, marker: "" },
  body: { font: "F1", size: 9.6, leading: 13.2, spaceBefore: 3, indent: 0, marker: "" },
  bullet: { font: "F1", size: 9.6, leading: 13.2, spaceBefore: 1, indent: 14, marker: "- " },
  mono: { font: "F3", size: 7, leading: 8.9, spaceBefore: 0, indent: 0, marker: "" },
};

const winAnsiSafe = (text: string) => text
  .replaceAll("\u2018", "'").replaceAll("\u2019", "'").replaceAll("\u201C", '"').replaceAll("\u201D", '"')
  .replaceAll("\u2013", "-").replaceAll("\u2014", "-").replaceAll("\u2026", "...").replaceAll("\u00A0", " ");

/** ASCII only, so every byte written is one byte of the stream the reader parses back. */
function ascii(text: string) {
  for (const char of text) {
    if (char.charCodeAt(0) < 32 || char.charCodeAt(0) > 126) {
      throw new Error(`Only printable ASCII can be drawn: ${JSON.stringify(text)}`);
    }
  }
  return text;
}

const charWidth = (char: string) => {
  if (char === " ") return 278;
  if (/[0-9]/.test(char)) return 556;
  if (/[A-Z]/.test(char)) return 667;
  if (/[a-z]/.test(char)) return 500;
  if (/[.,:;'!|]/.test(char)) return 278;
  return 500;
};

function textWidth(text: string, style: Style) {
  if (style.font === "F3") return text.length * 600 * style.size / 1000;
  return [...text].reduce((sum, char) => sum + charWidth(char), 0) * style.size / 1000;
}

function wrap(text: string, style: Style, width: number, first = "") {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = first;
  for (const word of words) {
    const candidate = current === first ? `${first}${word}` : `${current} ${word}`;
    if (textWidth(candidate, style) <= width || current === first) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current.trim()) lines.push(current);
  return lines.length ? lines : [first.trim()];
}

interface Placed {
  font: FontKey;
  size: number;
  x: number;
  y: number;
  text: string;
}

function escapePdf(text: string) {
  return text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

/** Lay the lines onto pages, then draw each page with a running header and a footer. */
function paginate(lines: DocumentLine[], header: string, footer: string) {
  const pages: Placed[][] = [];
  let current: Placed[] = [];
  let y = bodyTop;
  const newPage = () => {
    pages.push(current);
    current = [];
    y = bodyTop;
  };
  for (const [index, line] of lines.entries()) {
    if (line.kind === "spacer") {
      y -= 8;
      continue;
    }
    // A table or list never starts as the last line of a page.
    if (line.kind === "mono" && lines[index - 1]?.kind !== "mono" && y - 46 < bodyBottom) newPage();
    const style = styles[line.kind];
    const text = ascii(winAnsiSafe(line.text ?? ""));
    const width = contentWidth - style.indent - textWidth(style.marker, style);
    const wrapped = style.font === "F3" ? [text] : wrap(text, style, width, style.marker);
    if (style.font === "F3" && textWidth(text, style) > contentWidth) {
      throw new Error(`A monospaced line is wider than the page: ${JSON.stringify(text)}`);
    }
    let first = true;
    for (const part of wrapped) {
      y -= first ? style.spaceBefore : 0;
      y -= style.leading;
      if (y < bodyBottom) {
        newPage();
        y -= first ? style.spaceBefore : 0;
        y -= style.leading;
      }
      const right = margin + style.indent + textWidth(part, style);
      if (right > pageWidth - margin + 1) {
        throw new Error(`A line overruns the right margin by ${(right - pageWidth + margin).toFixed(1)}pt: `
          + JSON.stringify(part));
      }
      current.push({ font: style.font, size: style.size, x: margin + style.indent, y, text: part });
      first = false;
    }
  }
  pages.push(current);
  return pages
    .filter((page, index) => page.length > 0 || index === 0)
    .map((page, index, all) => [
      { font: "F1" as FontKey, size: 7.5, x: margin, y: bodyTop + 30, text: header },
      { font: "F1" as FontKey, size: 7.5, x: pageWidth - margin - textWidth(`Page ${index + 1} of ${all.length}`, styles.meta),
        y: bodyTop + 30, text: `Page ${index + 1} of ${all.length}` },
      ...page,
      { font: "F1" as FontKey, size: 7.5, x: margin, y: bodyBottom - 26, text: footer },
    ]);
}

function pageStream(items: Placed[]) {
  const parts: string[] = ["0.6 w 0.35 0.35 0.35 RG", `${margin} ${bodyTop + 20} m ${pageWidth - margin} ${bodyTop + 20} l S`,
    `${margin} ${bodyBottom - 14} m ${pageWidth - margin} ${bodyBottom - 14} l S`];
  for (const item of items) {
    parts.push(`BT /${item.font} ${item.size} Tf 1 0 0 1 ${item.x.toFixed(2)} ${item.y.toFixed(2)} Tm (${escapePdf(item.text)}) Tj ET`);
  }
  return `${parts.join("\n")}\n`;
}

const fonts: Record<FontKey, string> = {
  F1: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  F2: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  F3: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>",
};

/** Build one PDF from explicit lines. `header` prints on every page and names the document. */
export function textDocument(input: { header: string; footer: string; lines: DocumentLine[] }): Buffer {
  const pages = paginate(input.lines, input.header, input.footer);
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${6 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    fonts.F1, fonts.F2, fonts.F3,
  ];
  for (const items of pages) {
    const stream = pageStream(items);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] `
      + `/Contents ${objects.length + 2} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  }
  let pdf = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  return Buffer.from(pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    + offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

/** The widest monospaced row a page can hold at the table size; table authors are held to it. */
export const monoColumns = Math.floor(contentWidth / (600 * styles.mono.size / 1000));

/**
 * Render the small Markdown subset the source documents are authored in: headings, paragraphs,
 * bullets and pipe tables. Soft line breaks inside a paragraph or a bullet are joined, so a source
 * document can be written at a readable width without changing what the page shows. Tables are drawn
 * in Courier so columns line up and a row stays one line.
 */
export function markdownLines(markdown: string): DocumentLine[] {
  const blocks: DocumentLine[] = [];
  const rows = markdown.replaceAll("\r\n", "\n").split("\n");
  const open = () => blocks[blocks.length - 1];
  for (let index = 0; index < rows.length; index += 1) {
    const line = rows[index]!.trimEnd();
    if (!line.trim()) {
      blocks.push({ kind: "spacer" });
      continue;
    }
    if (line.startsWith("|")) {
      const table: string[][] = [];
      while (index < rows.length && rows[index]!.trim().startsWith("|")) {
        const cellsHere = rows[index]!.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
        if (!cellsHere.every((cell) => /^:?-{2,}:?$/.test(cell))) table.push(cellsHere);
        index += 1;
      }
      index -= 1;
      blocks.push(...tableLines(table));
      continue;
    }
    const previous = open();
    const continues = line.startsWith("  ") || (!/^[#>]|^- /.test(line) && (previous?.kind === "body" || previous?.kind === "bullet"));
    if (continues && previous && (previous.kind === "body" || previous.kind === "bullet")) {
      previous.text = `${previous.text ?? ""} ${line.trim()}`.trim();
      continue;
    }
    if (line.startsWith("- ")) blocks.push({ kind: "bullet", text: line.slice(2) });
    else if (line.startsWith("### ")) blocks.push({ kind: "subheading", text: line.slice(4) });
    else if (line.startsWith("## ")) blocks.push({ kind: "heading", text: line.slice(3) });
    else if (line.startsWith("# ")) blocks.push({ kind: "title", text: line.slice(2) });
    else if (line.startsWith("> ")) blocks.push({ kind: "meta", text: line.slice(2) });
    else blocks.push({ kind: "body", text: line });
  }
  return blocks;
}

function tableLines(table: string[][]): DocumentLine[] {
  const columns = Math.max(...table.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(...table.map((row) => (row[column] ?? "").length)));
  const total = widths.reduce((sum, width) => sum + width, 0) + (columns - 1) * 3;
  if (total > monoColumns) {
    throw new Error(`A table needs ${total} monospaced columns but the page holds ${monoColumns}: ${JSON.stringify(table[0])}`);
  }
  const rule = widths.map((width) => "-".repeat(width)).join("   ");
  return table.flatMap((row, index) => {
    const drawn: DocumentLine[] = [{
      kind: "mono",
      text: widths.map((width, column) => (row[column] ?? "").padEnd(width)).join("   ").trimEnd(),
    }];
    if (index === 0) drawn.push({ kind: "mono", text: rule });
    return drawn;
  });
}
