import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { listResearchNotes, recordResearchRun, reviewResearchNote } from "../../src/server/gc-intake/web-research";
import { avery, ORG_A } from "./helpers";

afterEach(async () => {
  await getPool().query("delete from gc_research_notes");
});

async function project() {
  const id = randomUUID();
  await getPool().query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Research Project',$3)",
    [id, ORG_A, avery.userId]);
  return id;
}

const run = (notes = 1) => ({
  notes: Array.from({ length: notes }, (_, index) => ({
    packageCode: index ? null : "steel",
    question: "Are there public mill outages in this window?",
    finding: `A public notice reports a pause in rolling (${index + 1}).`,
    state: "unverified" as const,
    citations: [{ url: "https://example.gov/notice", title: "Mill notice",
      quote: "The mill will pause rolling for six weeks.", publishedOrUpdated: "2026-11-02" }],
  })),
  gaps: ["No local capacity figure was published."],
  mode: "tool" as const, promptSha256: "a".repeat(64), usageMicros: 41_000, searchRequests: 2, dropped: 1,
});

it("stores an unverified note with its citations and keeps review a separate step", async () => {
  const projectId = await project();
  const saved = await recordResearchRun(getPool(), avery, projectId, run());
  expect(saved.ids).toHaveLength(1);
  expect(saved.dropped).toBe(1);
  const notes = await listResearchNotes(getPool(), ORG_A, projectId);
  expect(notes[0]).toMatchObject({ packageCode: "steel", state: "unverified", mode: "tool",
    reviewedState: null, reviewedByName: null, citations: [{ url: "https://example.gov/notice" }] });

  await reviewResearchNote(getPool(), avery, projectId, notes[0]!.id, "accepted");
  const reviewed = await listResearchNotes(getPool(), ORG_A, projectId);
  expect(reviewed[0]).toMatchObject({ reviewedState: "accepted", reviewedByName: avery.displayName });
  await expect(reviewResearchNote(getPool(), avery, projectId, reviewed[0]!.id, "dismissed"))
    .rejects.toThrow(/Research note unavailable/);

  // The evidence and its sources are immutable; only the review columns may change.
  await expect(getPool().query("update gc_research_notes set finding = 'changed' where id = $1", [reviewed[0]!.id]))
    .rejects.toThrow(/immutable/);
  await closePool();
});

it("never shows a note past its expiry", async () => {
  const projectId = await project();
  await getPool().query(`insert into gc_research_notes
    (org_id, project_id, package_code, question, finding, citations, mode, prompt_sha256, model, usage_micros,
     search_requests, created_by, created_at, expires_at)
    values ($1,$2,'steel','Are there public mill outages in this window?','A notice reports a pause in rolling.',
      $3,'tool',$4,'claude-sonnet-4-6',41000,2,$5, now() - interval '100 hours', now() - interval '1 hour')`,
  [ORG_A, projectId, JSON.stringify([{ url: "https://example.gov/notice", title: "Mill notice",
    quote: "The mill will pause rolling for six weeks.", publishedOrUpdated: "2026-11-02" }]),
    "a".repeat(64), avery.userId]);
  expect(await listResearchNotes(getPool(), ORG_A, projectId)).toEqual([]);
  // Reading the workspace sweeps the expired row rather than leaving it to look usable.
  expect((await getPool().query("select 1 from gc_research_notes where org_id = $1", [ORG_A])).rowCount).toBe(0);
  await closePool();
});
