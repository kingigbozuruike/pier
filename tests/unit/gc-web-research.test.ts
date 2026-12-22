import { describe, expect, it, vi } from "vitest";
import {
  pastedSources, researchEnabled, researchPrompt, researchQuestions, researchSystem, validateResearch,
} from "../../src/server/gc-intake/web-research";

const cite = (overrides: Record<string, unknown> = {}) => ({ url: "https://example.gov/notice", title: "Mill notice",
  quote: "The mill will pause rolling for six weeks.", publishedOrUpdated: "2026-11-02", ...overrides });

const note = (overrides: Record<string, unknown> = {}) => ({ packageCode: "steel", question: "Are there public mill outages?", finding: "A public notice reports a six-week pause in rolling.", state: "unverified",
  citations: [cite()], ...overrides });

it("keeps a cited, source-backed note and nothing else", () => {
  const result = validateResearch({ notes: [note()], gaps: ["No local capacity figure was published."] },
    new Set(["https://example.gov/notice"]), []);
  expect(result.notes).toHaveLength(1);
  expect(result.notes[0]).toMatchObject({ packageCode: "steel", state: "unverified",
    citations: [{ url: "https://example.gov/notice", title: "Mill notice" }] });
  expect(result.gaps).toEqual(["No local capacity figure was published."]);
  expect(result.dropped).toBe(0);
});

it("drops an invented URL, an uncited note, a paraphrase and a forbidden claim", () => {
  const allowed = new Set(["https://example.gov/notice"]);
  const invented = validateResearch({ notes: [note({ citations: [cite({ url: "https://invented.example/a" })] })] }, allowed, []);
  expect(invented.notes).toHaveLength(0);
  expect(invented.dropped).toBe(1);

  const uncited = validateResearch({ notes: [note({ citations: [] })] }, allowed, []);
  expect(uncited.notes).toHaveLength(0);

  // In pasted mode the quote has to be in the text Pier actually holds.
  const sources = [{ url: "https://example.gov/notice", title: "Mill notice", text: "Rolling pauses for six weeks from March." }];
  const paraphrase = validateResearch({ notes: [note()] }, allowed, sources);
  expect(paraphrase.notes).toHaveLength(0);
  const grounded = validateResearch({ notes: [note({ citations: [cite({ quote: "pauses for six weeks" })] })] },
    allowed, sources);
  expect(grounded.notes).toHaveLength(1);

  expect(validateResearch({ notes: [note({ finding: "This is the lowest price and we recommend the award." })] },
    allowed, []).notes).toHaveLength(0);
  expect(validateResearch({ notes: [note({ finding: "The price is $1,240 per tonne, best value." })] }, allowed, [])
    .notes).toHaveLength(0);
});

it("shortens a long finding to whole sentences and never cuts a word", () => {
  const allowed = new Set(["https://example.gov/notice"]);
  const first = "A public notice reports a six-week pause in rolling at two U.S. mills.";
  const second = "Fabricators quote jumbo sections, meaning heavy wide-flange shapes, on a separate and longer queue than the standard shapes.";
  const third = "The notice gives no date for the restart of either mill and says the schedule will be reviewed monthly.";
  const result = validateResearch({ notes: [note({ finding: `${first} ${second} ${third}` })] }, allowed, []);
  expect(result.notes[0]!.finding).toBe(`${first} ${second}`);
  expect(result.notes[0]!.finding.length).toBeLessThanOrEqual(240);
  const one = `${"A public notice reports a pause in rolling that affects every jumbo section order placed this quarter, ".repeat(3)}and nothing else.`;
  const single = validateResearch({ notes: [note({ finding: one })] }, allowed, []).notes[0]!.finding;
  expect(single.length).toBeLessThanOrEqual(240);
  expect(single).toMatch(/rolling that affects every jumbo section order placed this quarter\.$/);
  const gap = validateResearch({ notes: [], gaps: [`${first} ${second} ${third}`] }, allowed, []).gaps[0]!;
  expect(gap.endsWith(".")).toBe(true);
  expect(gap).not.toContain("...");
});

it("refuses a claim that is not marked unverified", () => {
  const result = validateResearch({ notes: [note({ state: "confirmed" })] }, new Set(["https://example.gov/notice"]), []);
  expect(result.notes).toHaveLength(0);
});

it("bounds the questions and reads pasted sources strictly", () => {
  expect(researchQuestions(["  Are there mill outages in this window?  ", "Are there mill outages in this window?",
    "Is there an import tariff change?", "Are tariffs changing this year?", "Is there a strike risk?"])).toEqual([
    "Are there mill outages in this window?", "Is there an import tariff change?", "Are tariffs changing this year?"]);
  expect(() => researchQuestions(["short"])).toThrow(/12 to 240/);
  expect(() => researchQuestions(["   "])).toThrow(/at least one/);
  expect(pastedSources("")).toEqual([]);
  expect(pastedSources("https://example.gov/notice Mill notice\nThe notice says rolling pauses for six weeks."))
    .toEqual([{ url: "https://example.gov/notice", title: "Mill notice",
      text: "The notice says rolling pauses for six weeks." }]);
  expect(() => pastedSources("example.gov/notice\nToo short text")).toThrow(/https URL/);
  expect(() => pastedSources("https://example.gov/a\nlong enough text here\n\nhttps://example.gov/b\nmore text here"))
    .toThrow(/at least a sentence|Paste the text/);
});

it("tells the model what it may not do", () => {
  expect(researchSystem).toMatch(/Never state a price/);
  expect(researchSystem).toMatch(/state is always "unverified"/);
  expect(researchSystem).toMatch(/never paraphrase inside quote/);
  const prompt = researchPrompt({ project: { name: "Summit", jobReference: "SUM-104" },
    packages: [{ code: "steel", scope: "Framing", needByWeek: 48, forecastWeek: 56, weeksBeyondNeed: 8 }],
    risk: [{ package: "steel", finding: "Forecast is 8 weeks past the need-by week." }],
    questions: ["Are there mill outages?"] }, []);
  expect(JSON.parse(prompt)).toMatchObject({ mode: "tool", project: { name: "Summit" },
    risk: [{ package: "steel" }], questions: ["Are there mill outages?"] });
});

describe("the research gate", () => {
  it("needs its own switch and the confirmed pricing line", () => {
    expect(researchEnabled({}).enabled).toBe(false);
    expect(researchEnabled({ PIER_RESEARCH_ENABLE: "1" }).enabled).toBe(false);
    expect(researchEnabled({ PIER_RESEARCH_ENABLE: "1", PIER_ANTHROPIC_PRICING_CONFIRMED: "wrong",
      ANTHROPIC_API_KEY: "k" }).enabled).toBe(false);
    expect(researchEnabled({}).reason).toBe("Public-source research is switched off for this workspace.");
    expect(researchEnabled({ PIER_RESEARCH_ENABLE: "1" }).reason)
      .toBe("Research needs the confirmed Anthropic pricing line and an API key.");
  });
});

// Keeps the vi import meaningful for future provider fakes in this file.
void vi;

it("checks a tool-mode quote against the provider's own cited text when it sends one", () => {
  const allowed = new Set(["https://example.gov/notice"]);
  const providerQuote = new Map([["https://example.gov/notice", "The mill will pause rolling for six weeks. Rolling resumes in March."]]);
  const grounded = validateResearch({ notes: [note()] }, allowed, [], providerQuote);
  expect(grounded.notes).toHaveLength(1);
  const invented = validateResearch({ notes: [note({ citations: [cite({ quote: "Rolling resumes immediately." })] })] },
    allowed, [], providerQuote);
  expect(invented.notes).toHaveLength(0);
  expect(invented.dropped).toBe(1);
});

it("leaves the quote unchecked when the provider sends no cited text", () => {
  const unchecked = validateResearch({ notes: [note()] }, new Set(["https://example.gov/notice"]), []);
  expect(unchecked.notes).toHaveLength(1);
});
