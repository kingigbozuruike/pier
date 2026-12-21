import { expect, it, vi } from "vitest";
import { pilotCopy, formatCalendarDate } from "../../src/server/live-pilot/copy";
import { pilotFailure } from "../../src/server/live-pilot/failure";

/**
 * The spec's copy test: every visible word has to make sense to someone in construction, and none of
 * it may name a model, a model price, or the pilot's own machinery. This checks the copy module; the
 * browser suite checks the same list against the rendered screens, where the values a document or a
 * message supplied are visible too.
 */
const banned = ["anthropic", "claude", "sonnet", "haiku", "gpt", "llm", "ledger", "digest", "sha256",
  "interpretation", "attest", "retention", "pilot operator", "fictional", "synthetic", "simulated",
  "demo", "local", "recorded in", "decided by pilot", "just use this text"];

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return [String(value(2, "2027-01-04"))];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

it("says nothing on the pilot screen that a person in construction would not use", () => {
  // Refusals are logged with their reason; the sentence a person sees is what this checks.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  for (const text of [...strings(pilotCopy), pilotFailure(new Error("anything")),
    formatCalendarDate("2027-11-29")]) {
    const lower = text.toLowerCase();
    for (const word of banned) expect(lower, `“${text}” says “${word}”`).not.toContain(word);
  }
});

it("names the three things a person needs on a notice and nothing else", () => {
  expect(pilotCopy.title).toBe("Live Pilot");
  expect(pilotCopy.watching).toBe("Pier is watching the inbox.");
  expect(pilotCopy.approve).toBe("Approve");
  expect(pilotCopy.reject).toBe("Not a project");
  expect(pilotCopy.documents(1)).toBe("1 document");
  expect(pilotCopy.documents(3)).toBe("3 documents");
  expect(pilotCopy.held("x@example.invalid")).toContain("could not confirm who sent it");
});

it("writes a date the way a job sheet does", () => {
  expect(formatCalendarDate("2027-11-29")).toBe("29 November 2027");
  expect(formatCalendarDate("2028-01-10")).toBe("10 January 2028");
});
