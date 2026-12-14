import { invalid } from "../errors";

/** Bump when parsing behavior changes; stored on every import. */
export const CSV_PARSER_VERSION = "csv-1";

export const CSV_LIMITS = {
  maxRows: 5000,
  maxColumns: 50,
  maxCellChars: 2000,
} as const;

export type Delimiter = "," | ";" | "\t";

export interface ParsedCsv {
  delimiter: Delimiter;
  header: string[];
  /** Data rows only. `rowNumber` is the 1-based record position, with the header as row 1. */
  rows: { rowNumber: number; cells: string[] }[];
}

const fileError = (message: string) => invalid(message, { file: message });

/**
 * Strict UTF-8 CSV reader. Nothing is evaluated, coerced or dropped: every
 * record after the header is returned, including blank and ragged ones.
 */
export function parseCsv(bytes: Buffer): ParsedCsv {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw fileError("The file is not UTF-8 text. Re-save it as CSV UTF-8 and upload again.");
  }
  if (text.includes("\u0000")) throw fileError("The file contains binary data, not CSV text.");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const delimiter = detectDelimiter(text);
  const records = readRecords(text, delimiter);
  // A trailing newline yields one final empty record; that is not a row.
  const last = records[records.length - 1];
  if (last && last.length === 1 && last[0] === "") records.pop();

  const headerRecord = records[0];
  if (!headerRecord || headerRecord.every((cell) => cell.trim() === "")) {
    throw fileError("The first row must contain column headings.");
  }
  if (headerRecord.length > CSV_LIMITS.maxColumns) {
    throw fileError(`The file has more than ${CSV_LIMITS.maxColumns} columns.`);
  }
  const header = headerRecord.map((cell) => cell.trim());
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) throw fileError("The file has headings but no rows.");
  if (dataRecords.length > CSV_LIMITS.maxRows) {
    throw fileError(`The file has more than ${CSV_LIMITS.maxRows} rows. Split it and upload each part.`);
  }
  const rows = dataRecords.map((cells, index) => {
    const rowNumber = index + 2;
    if (cells.length > CSV_LIMITS.maxColumns) {
      throw fileError(`Row ${rowNumber} has more than ${CSV_LIMITS.maxColumns} columns.`);
    }
    return { rowNumber, cells };
  });
  return { delimiter, header, rows };
}

function detectDelimiter(text: string): Delimiter {
  // Count candidates in the header record only, outside quotes.
  const counts: Record<Delimiter, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "\n" || ch === "\r")) break;
    else if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) counts[ch]++;
  }
  if (counts[","] >= counts[";"] && counts[","] >= counts["\t"]) return ",";
  return counts[";"] >= counts["\t"] ? ";" : "\t";
}

function readRecords(text: string, delimiter: Delimiter): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let inQuotes = false;
  let cellWasQuoted = false;

  const endCell = () => {
    if (cell.length > CSV_LIMITS.maxCellChars) {
      throw fileError(`Row ${records.length + 1} has a cell longer than ${CSV_LIMITS.maxCellChars} characters.`);
    }
    record.push(cell);
    cell = "";
    cellWasQuoted = false;
  };
  const endRecord = () => {
    endCell();
    records.push(record);
    record = [];
    if (records.length > CSV_LIMITS.maxRows + 2) {
      throw fileError(`The file has more than ${CSV_LIMITS.maxRows} rows. Split it and upload each part.`);
    }
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (cell.length === 0 && !cellWasQuoted) {
        inQuotes = true;
        cellWasQuoted = true;
      } else {
        throw fileError(`Row ${records.length + 1} has a stray quote mark. Quote the whole cell and double any quotes inside it.`);
      }
    } else if (ch === delimiter) {
      endCell();
    } else if (ch === "\n") {
      endRecord();
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      endRecord();
    } else {
      if (cellWasQuoted) {
        throw fileError(`Row ${records.length + 1} has text after a closing quote mark.`);
      }
      cell += ch;
    }
  }
  if (inQuotes) throw fileError("The file ends inside an open quote mark.");
  endRecord();
  return records;
}
