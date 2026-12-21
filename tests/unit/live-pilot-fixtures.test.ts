import { readFile } from "node:fs/promises";
import { afterAll, expect, it, vi } from "vitest";
import { closePool } from "../../src/server/db/pool";
import { documentLines, readDocumentText } from "../../src/server/project-intake/documents";
import { validateReading } from "../../src/server/project-intake/reading";
import { interpretGmailText } from "../../src/server/gc-intake/model-interpretation";
import { fixtureModel } from "../../src/server/live-pilot/offline-model";

/**
 * The transcripts a fixture run replays have to be answers a real model could have given about the
 * real Summit documents: every quote in them is text the document carries, and the project email is
 * the one in `docs/demo/summit`, not a rewritten copy of it. This is what keeps the offline run and
 * the live run exercising the same validation.
 */
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async () => "reservation", haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined, releaseInterpretationBudget: async () => undefined,
}));

afterAll(async () => { await closePool(); });

const fixtureDir = "tests/fixtures/live-pilot";
const envelope = (json: unknown) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(json) }] });

it("keeps the fixture email identical to the one the demo set sends", async () => {
  const source = (await readFile("docs/demo/summit/project-email.txt", "utf8")).split("\n");
  expect(source[0]).toMatch(/^Subject: Summit Office Development SUM-104: schematic design package for procurement$/);
  const body = (await readFile(`${fixtureDir}/project-email-body.txt`, "utf8"));
  expect(body).toBe(source.slice(1).join("\n").replace(/^\n+/, ""));
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4096);
});

it.each([
  ["owner-program.pdf", "document-owner-program.json"],
  ["architect-schematic-design.pdf", "document-architect-schematic-design.json"],
  ["milestone-schedule.csv", "document-milestone-schedule.json"],
  ["milestone-schedule.pdf", "document-milestone-schedule-pdf.json"],
])("holds the %s transcript to the document it quotes", async (filename, transcript) => {
  const text = await readDocumentText(await readFile(`docs/demo/summit/${filename}`));
  if (text.state !== "text_read") throw new Error(`${filename} is not readable`);
  const raw = JSON.parse(await readFile(`${fixtureDir}/model/${transcript}`, "utf8"));
  const reading = validateReading(envelope(raw), documentLines(text.text));
  expect(reading.packages.length).toBeGreaterThan(0);
});

it("reads the real Summit email's project facts from the fixture answer, and calls no model", async () => {
  const model = fixtureModel(`${fixtureDir}/model`);
  const text = await readFile(`${fixtureDir}/project-email-body.txt`, "utf8");
  const proposal = await interpretGmailText({ userId: "u", orgId: "o" } as never, "project",
    { messageId: "m1", text }, { enabled: true, provider: model }, async () => undefined);
  expect(proposal.facts.map(({ field, state }) => [field, state])).toEqual([
    ["project_name", "provisional"], ["job_reference", "provisional"], ["location", "provisional"],
    ["project_stage", "provisional"], ["scope", "unresolved"],
  ]);
  const values = proposal.facts.map((fact) => fact.evidence[0]?.value);
  expect(values).toContain("Summit Office Development");
  expect(values).toContain("SUM-104");
  expect(values).toContain("1180 Kestrel Parkway, Summit Ridge, Colorado");
  expect(values).toContain("Schematic design, about 60 percent complete");
});

it("keeps the project facts that verified when the prose scope cannot be quoted", async () => {
  // The failure mode #105 fixed: the model paraphrases the scope, so that one fact cannot be anchored.
  // The project name and job reference are labelled lines, and they must still stand.
  const model = fixtureModel(`${fixtureDir}/model`, { project: "project-prose-scope" });
  const text = await readFile(`${fixtureDir}/project-email-body.txt`, "utf8");
  const proposal = await interpretGmailText({ userId: "u", orgId: "o" } as never, "project",
    { messageId: "m1", text }, { enabled: true, provider: model }, async () => undefined);
  expect(proposal.facts.map(({ field }) => field)).toEqual([
    "project_name", "job_reference", "location",
  ]);
});

it("reads the proposed packages out of the schedule's own rows", async () => {
  const text = await readDocumentText(await readFile("docs/demo/summit/milestone-schedule.csv"));
  if (text.state !== "text_read") throw new Error("the schedule is not readable");
  const raw = JSON.parse(await readFile(`${fixtureDir}/model/document-milestone-schedule.json`, "utf8"));
  const reading = validateReading(envelope(raw), documentLines(text.text));
  expect(reading.packages.map((pkg) => [pkg.code, pkg.needBy?.week, pkg.releaseStart?.week])).toEqual([
    ["steel", 48, 16], ["roofing", 52, 30], ["cooling", 54, 24], ["switchgear", 56, 26], ["glazing", 58, 30],
  ]);
  // The release week is a schedule detail, so a quote the document does not carry leaves it out
  // rather than refusing a reading everything else supports.
  const unquoted = structuredClone(raw);
  unquoted.packages[0].release_start.quote = "a line this document does not have";
  expect(validateReading(envelope(unquoted), documentLines(text.text)).packages[0]?.releaseStart).toBeNull();
});
