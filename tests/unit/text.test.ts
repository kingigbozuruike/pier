import { describe, expect, it } from "vitest";
import { clipText } from "../../src/server/text";

const codePoints = (text: string) => Array.from(text).length;
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("clipText", () => {
  it("leaves text within the limit untouched", () => {
    expect(clipText("abc", 3)).toBe("abc");
    expect(clipText("🔌🔌", 2)).toBe("🔌🔌");
  });

  it("never splits a character, and stays within the limit in code points", () => {
    const cases = ["🔌", "👩‍👩‍👧‍👦", "🇺🇸", "👍🏽", "é", "e\u0301", "中"];
    for (const ch of cases) {
      for (let pad = 0; pad < 12; pad++) {
        for (const max of [5, 8, 10]) {
          const out = clipText(`${"x".repeat(pad)}${ch}${"y".repeat(10)}`, max);
          expect(out).not.toMatch(loneSurrogate);
          expect(codePoints(out)).toBeLessThanOrEqual(max);
          const kept = out.endsWith("…") ? out.slice(0, -1) : out;
          expect(kept.includes(ch) || !kept.slice(pad).length).toBe(true);
        }
      }
    }
  });

  it("drops a character that does not fit whole", () => {
    expect(clipText(`${"x".repeat(39)}🔌${"x".repeat(5)}`, 41)).toBe(
      `${"x".repeat(39)}🔌…`,
    );
    expect(clipText(`${"x".repeat(39)}👩‍👩‍👧‍👦tail`, 41)).toBe(`${"x".repeat(39)}…`);
  });
});
