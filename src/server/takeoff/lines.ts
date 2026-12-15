import { clipText } from "../text";

/** Bump when mapping or normalization rules change; stored on every import. */
export const MAPPING_VERSION = "map-1";

export const TAKEOFF_FIELDS = ["itemRef", "description", "spec", "quantity", "unit", "notes"] as const;
export type TakeoffField = (typeof TAKEOFF_FIELDS)[number];
export const REQUIRED_FIELDS: TakeoffField[] = ["description", "quantity", "unit"];

export const FIELD_LABELS: Record<TakeoffField, string> = {
  itemRef: "Item reference",
  description: "Description",
  spec: "Specification",
  quantity: "Quantity",
  unit: "Unit",
  notes: "Notes",
};

export const FIELD_MAX: Record<Exclude<TakeoffField, "quantity">, number> = {
  itemRef: 200,
  description: 1000,
  spec: 1000,
  unit: 50,
  notes: 2000,
};

/** Source column index (0-based) for each takeoff field; null means not mapped. */
export type ColumnMapping = Record<TakeoffField, number | null>;

const HEADER_HINTS: Record<TakeoffField, RegExp> = {
  itemRef: /^(item|item\s*(no|number|ref|code|#)|ref|code|sku|part(\s*(no|number|#))?|line)\.?$/i,
  description: /^(description|desc|material|item\s*description|name)$/i,
  spec: /^(spec|specification|specs|grade|standard|size)$/i,
  quantity: /^(qty|quantity|count|amount)\.?$/i,
  unit: /^(unit|units|uom|u\/m|unit\s*of\s*measure)$/i,
  notes: /^(notes?|comments?|remarks?)$/i,
};

/** A starting suggestion from the headings. The buyer confirms or changes it. */
export function suggestMapping(header: string[]): ColumnMapping {
  const mapping = emptyMapping();
  const used = new Set<number>();
  for (const field of TAKEOFF_FIELDS) {
    const index = header.findIndex((name, i) => !used.has(i) && HEADER_HINTS[field].test(name.trim()));
    if (index >= 0) {
      mapping[field] = index;
      used.add(index);
    }
  }
  return mapping;
}

export function emptyMapping(): ColumnMapping {
  return { itemRef: null, description: null, spec: null, quantity: null, unit: null, notes: null };
}

/** Field errors for a mapping, or null when it can be applied. */
export function validateMapping(mapping: ColumnMapping, columnCount: number): Record<string, string> | null {
  const errors: Record<string, string> = {};
  const seen = new Map<number, TakeoffField>();
  for (const field of TAKEOFF_FIELDS) {
    const index = mapping[field];
    if (index === null) {
      if (REQUIRED_FIELDS.includes(field)) errors[field] = `Choose the column that holds the ${FIELD_LABELS[field].toLowerCase()}`;
      continue;
    }
    if (!Number.isInteger(index) || index < 0 || index >= columnCount) {
      errors[field] = "Choose a column from this file";
      continue;
    }
    const other = seen.get(index);
    if (other) errors[field] = `This column is already used for ${FIELD_LABELS[other].toLowerCase()}`;
    else seen.set(index, field);
  }
  return Object.keys(errors).length > 0 ? errors : null;
}

const QUANTITY_RE = /^\d{1,12}(\.\d{1,6})?$/;

/**
 * Accepts a plain positive decimal with at most six fractional digits.
 * No rounding, no thousands separators, no units inside the number.
 */
export function parseQuantity(raw: string): { value: string } | { error: string } {
  const text = raw.trim();
  if (text === "") return { error: "Quantity is missing" };
  if (!QUANTITY_RE.test(text)) {
    if (/^\d{1,12}\.\d{7,}$/.test(text)) return { error: "Quantity has more than six decimal places" };
    return { error: "Quantity must be a plain positive number, such as 120 or 12.5" };
  }
  if (/^0+(\.0+)?$/.test(text)) return { error: "Quantity must be greater than zero" };
  return { value: text };
}

export interface NormalizedLine {
  raw: Record<TakeoffField, string | null>;
  itemRef: string | null;
  description: string | null;
  spec: string | null;
  quantity: string | null;
  unit: string | null;
  notes: string | null;
  /** Set when the row is wider than the file's rows (see RowShape): its values may have shifted columns. */
  shapeIssue: string | null;
}

/**
 * How wide a row may be before it is treated as shifted. Extra empty cells are
 * only a file's format when every filled row carries them (a trailing delimiter
 * on each line); one row wider than the rest may hide a delimiter inside a value.
 */
export interface RowShape {
  headerWidth: number;
  maxWidth: number;
}

export function rowShapeOf(header: string[], rows: { cells: string[] }[]): RowShape {
  const headerWidth = header.length;
  const filled = rows.filter((r) => !isBlankRow(r.cells));
  const minWidth = Math.min(...filled.map((r) => r.cells.length));
  return { headerWidth, maxWidth: filled.length >= 2 && minWidth > headerWidth ? minWidth : headerWidth };
}

/** A row wider than its file's rows cannot be mapped safely: the extra delimiter may sit inside any value. */
export function rowShapeIssue(cells: string[], shape: RowShape): string | null {
  const extra = cells.slice(shape.headerWidth).filter((cell) => cell.trim() !== "");
  if (extra.length === 0 && cells.length <= shape.maxWidth) return null;
  const shown = extra.slice(0, 3).map((cell) => `"${truncate(cell.trim())}"`).join(", ");
  return (
    `Row has ${cells.length} cells under ${shape.headerWidth} headings, so values may have shifted columns` +
    (extra.length > 0 ? ` (extra ${shown}${extra.length > 3 ? ", …" : ""})` : "") +
    `. Check the line against the file and save it`
  );
}

const clean = (value: string | null): string | null => {
  const text = value?.trim() ?? "";
  return text === "" ? null : text;
};

/** Maps one source row. Raw values are kept exactly; normalized values are trimmed and validated. */
export function normalizeRow(cells: string[], mapping: ColumnMapping, shape: RowShape): NormalizedLine {
  const raw = emptyMapping() as unknown as Record<TakeoffField, string | null>;
  for (const field of TAKEOFF_FIELDS) {
    const index = mapping[field];
    raw[field] = index === null ? null : (cells[index] ?? null);
  }
  const text = (field: Exclude<TakeoffField, "quantity">) => {
    const value = clean(raw[field]);
    return value !== null && value.length > FIELD_MAX[field] ? null : value;
  };
  const quantity = raw.quantity === null ? null : parseQuantity(raw.quantity);
  return {
    raw,
    itemRef: text("itemRef"),
    description: text("description"),
    spec: text("spec"),
    quantity: quantity && "value" in quantity ? quantity.value : null,
    unit: text("unit"),
    notes: text("notes"),
    shapeIssue: rowShapeIssue(cells, shape),
  };
}

export interface LineValues {
  itemRef?: string | null;
  spec?: string | null;
  rawItemRef?: string | null;
  rawSpec?: string | null;
  rawDescription?: string | null;
  rawQuantity?: string | null;
  rawUnit?: string | null;
  description: string | null;
  quantity: string | null;
  unit: string | null;
  /** The row's shape problem from import, until the buyer checks and saves the line. */
  shapeIssue?: string | null;
}

/** Reasons a line cannot be in scope yet. Empty means the line is complete. */
export function lineIssues(line: LineValues): string[] {
  const issues: string[] = [];
  if (line.shapeIssue) issues.push(line.shapeIssue);
  if (!line.description) {
    issues.push(tooLong(line.rawDescription, FIELD_MAX.description) ? "Description is too long" : "Description is missing");
  }
  if (!line.quantity) {
    const parsed = parseQuantity(line.rawQuantity ?? "");
    const shown = line.rawQuantity?.trim();
    issues.push("error" in parsed && shown ? `${parsed.error} (source value "${truncate(shown)}")` : "Quantity is missing");
  }
  if (!line.unit) {
    issues.push(tooLong(line.rawUnit, FIELD_MAX.unit) ? "Unit is too long" : "Unit is missing");
  }
  // An optional value that did not fit was not imported; the line stays out of scope until the buyer enters one.
  if (!line.itemRef && tooLong(line.rawItemRef, FIELD_MAX.itemRef)) {
    issues.push(`Item reference in the file is over ${FIELD_MAX.itemRef} characters and was not imported. Enter a shorter one`);
  }
  if (!line.spec && tooLong(line.rawSpec, FIELD_MAX.spec)) {
    issues.push(`Specification in the file is over ${FIELD_MAX.spec} characters and was not imported. Enter a shorter one`);
  }
  return issues;
}

const tooLong = (raw: string | null | undefined, max: number) => (raw?.trim().length ?? 0) > max;
const truncate = (text: string) => clipText(text, 41);

export const normalizedLineIssues = (n: NormalizedLine): string[] =>
  lineIssues({
    ...n,
    rawItemRef: n.raw.itemRef,
    rawSpec: n.raw.spec,
    rawDescription: n.raw.description,
    rawQuantity: n.raw.quantity,
    rawUnit: n.raw.unit,
  });

export const isBlankRow = (cells: string[]) => cells.every((cell) => cell.trim() === "");

export const LOOK_ALIKE_SHOWN = 5;
export interface LookAlikes {
  /** How many other lines look the same. */
  count: number;
  /** Positions of the first few of them; the rest are counted, not listed. */
  positions: number[];
}

/** Lines with equal keys look the same: same item reference, description, specification and unit. */
export const lookAlikeKey = (line: { description: string | null; spec: string | null; unit: string | null; itemRef: string | null }) =>
  [line.itemRef, line.description, line.spec, line.unit]
    .map((part) => (part ?? "").trim().replace(/\s+/g, " ").toLowerCase())
    .join("\u001f");

/** Lines that look the same get a warning, never a merge. Returns line id -> its look-alikes. */
export function findLookAlikes<T extends { id: string; position: number; description: string | null; spec: string | null; unit: string | null; itemRef: string | null }>(
  lines: T[],
): Map<string, LookAlikes> {
  const groups = new Map<string, T[]>();
  for (const line of lines) {
    if (!line.description) continue;
    const key = lookAlikeKey(line);
    const group = groups.get(key);
    if (group) group.push(line);
    else groups.set(key, [line]);
  }
  const out = new Map<string, LookAlikes>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group.slice(0, LOOK_ALIKE_SHOWN + 1);
    for (const line of group) {
      out.set(line.id, {
        count: group.length - 1,
        positions: first.filter((other) => other.id !== line.id).slice(0, LOOK_ALIKE_SHOWN).map((other) => other.position),
      });
    }
  }
  return out;
}
