import { expect, it } from "vitest";
import {
  acceptNoteCopy, citationLabel, emptyNotesCopy, modeChoiceCopy, researchBoundCopy, researchCeilingMicros, researchModes,
} from "../../src/components/gc-intake/research-copy";

/**
 * The click, the acceptance and the citation link are the three things PIER-38 asked the card to
 * state, and a dismissed, gated-off, empty, refused and ledger-exhausted card all need a live
 * provider call to reach, so the copy is pinned here instead of rendered.
 */
it("names both run modes and what each one reserves, before the click", () => {
  expect(researchModes).toEqual({ search: "Search the web", pasted: "Use pasted sources only" });
  expect(modeChoiceCopy).toBe("A run does one of these two things, and you pick which:");
  expect(researchCeilingMicros.search).toBe(729_360);
  expect(researchCeilingMicros.pasted).toBe(159_360);
  expect(researchBoundCopy(5_940_000)).toBe("Searching reserves at most $0.73 of the $6.00 ledger ($5.94 left)"
    + " and sends your questions plus this project's stored facts; reading pasted text reserves at most $0.16"
    + " and sends those plus the text you paste.");
  expect(researchBoundCopy(null)).toContain("of the $6.00 ledger and sends");
});

it("says how many notes a run dropped when the card comes back empty", () => {
  expect(emptyNotesCopy(undefined)).toBe("No research notes for this project yet.");
  expect(emptyNotesCopy("2")).toBe("No research notes for this project yet. The last run dropped 2 for missing or unusable sources.");
});

it("says what accepting a note does, and that it still feeds nothing", () => {
  expect(acceptNoteCopy).toBe(
    "Marks this reviewed by you and keeps it as an unverified note until it expires; it feeds nothing.");
});

it("keeps a citation readable at 390: host and path start visible, full URL behind the link", () => {
  const z = "\u200B";
  expect(citationLabel("https://www.example.gov/notices/2026/steel-mill-outage"))
    .toBe(`www.example.gov/notices/${z}2026/${z}steel-mill-…`);
  expect(citationLabel("https://example.gov/")).toBe("example.gov");
  expect(citationLabel("https://example.gov")).toBe("example.gov");
});
