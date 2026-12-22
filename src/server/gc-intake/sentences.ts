/** A text is cut at a whole word, never in the middle of one. */
export const clipWord = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const room = text.slice(0, limit - 3);
  const word = room.lastIndexOf(" ");
  return `${(word > limit / 2 ? room.slice(0, word) : room).trimEnd()}...`;
};

const sentenceEnd = /[.!?]["')\]]*(?=\s+[A-Z"'(\d]|\s*$)/g;

/**
 * Commentary a person reads is shortened to the whole sentences that fit. When not even the first sentence
 * fits, it is cut after the last complete clause that does and ended with a full stop; only a text with no
 * clause break to cut at is cut, and then at a whole word.
 */
export const clipSentences = (text: string, limit: number) => {
  if (text.length <= limit) return text;
  const fitting = [...text.matchAll(sentenceEnd)].map((match) => match.index + match[0].length).filter((end) => end <= limit).at(-1);
  if (fitting) return text.slice(0, fitting).trimEnd();
  const clause = text.slice(0, limit - 1).search(/[,;:][^,;:]*$/);
  return clause > limit / 2 ? `${text.slice(0, clause).trimEnd()}.` : clipWord(text, limit);
};

const code = /\b[A-Z]{1,4}-\d{1,3}\b/;

/**
 * A condition a trade attached, as a general contractor reads it: on one line, without the document gap
 * codes the design team uses among themselves ("(gap EN-06)"), and ending where a sentence ends — a text
 * that was cut off mid-sentence loses the part that was cut rather than showing it with dots.
 */
export function plainCondition(text: string) {
  let clean = text.replace(/\s+/g, " ").trim()
    .replace(new RegExp(`\\s*\\([^()]*${code.source}[^()]*\\)`, "g"), "")
    .replace(new RegExp(`\\s*\\b(?:gap|open item|item)\\s+${code.source}`, "gi"), "")
    .replace(/\s+([,.;:])/g, "$1").replace(/,\s*,/g, ",").trim();
  const cut = /(?:\.\.\.|\u2026)$/.test(clean);
  if (cut) {
    clean = clean.replace(/(?:\.\.\.|\u2026)$/, "").trimEnd();
    const whole = [...clean.matchAll(sentenceEnd)].map((match) => match.index + match[0].length).at(-1);
    clean = whole ? clean.slice(0, whole) : clipSentences(clean, Math.max(clean.length - 1, 1));
  }
  return clean.replace(/[.\s]+$/, "") || "";
}
