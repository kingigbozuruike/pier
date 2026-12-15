const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const codePoints = (text: string) => Array.from(text).length;

/**
 * Shortens text to at most `max` code points (what Postgres `length()` counts), ending in "…".
 * Cuts only between whole characters, so an emoji or accented letter is never split.
 */
export function clipText(text: string, max: number): string {
  if (codePoints(text) <= max) return text;
  const budget = max - 1;
  let out = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const size = codePoints(segment);
    if (used + size > budget) break;
    out += segment;
    used += size;
  }
  return `${out}…`;
}
