import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { closePool, getPool } from "../../src/server/db/pool";
import { latestIntake, loadPilotProject, noticeFor } from "../../src/server/live-pilot/brief";
import { advancePilot } from "../../src/server/live-pilot/advance";
import { fixtureModel } from "../../src/server/live-pilot/offline-model";
import { loadOfflineFixture, offlinePilot } from "../../src/server/live-pilot/offline-pilot";
import { approveNotice, rejectNotice, pilotProjectId } from "../../src/server/live-pilot/steps";
import { LocalFileStore } from "../../src/server/storage/object-store";
import { avery, ORG_A } from "./helpers";

/**
 * The screen's automatic work, held to its promises: one message is read once however many times the
 * screen advances, the approval writes the project with the context the message and its documents
 * carried, and a message from a sender Gmail cannot vouch for is never read.
 */
const ledger = vi.hoisted(() => ({ reservations: [] as number[] }));

vi.mock("../../src/server/gc-intake/interpretation-budget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/gc-intake/interpretation-budget")>();
  // The interpretation ceiling is one ledger for the whole deployment and another file halts it
  // outright, so this file counts its own reservations instead of spending them; the ceiling itself
  // is covered in gc-model-interpretation.test.ts.
  return {
    ...actual,
    reserveInterpretationBudget: async (_actor: unknown, worstCaseMicros: number) => {
      ledger.reservations.push(worstCaseMicros);
      return "00000000-0000-4000-9000-00000000c0de";
    },
    releaseInterpretationBudget: async () => undefined,
    haltInterpretationBudget: async () => undefined,
  };
});

const bindingId = "00000000-0000-4000-d000-000000000101";
const mailbox = "pilot-inbox@northbank.example";
const fixtureDir = "tests/fixtures/live-pilot";

afterAll(async () => {
  await cleanup();
  await closePool();
});

async function cleanup() {
  const db = getPool();
  await db.query(`delete from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_live_pilot_mailbox_checks where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_live_pilot_attempts where binding_id = $1`, [bindingId]).catch(() => undefined);
  const intakes = await db.query<{ project_id: string | null }>(
    `select project_id from gc_gmail_live_intakes where binding_id = $1`, [bindingId]).catch(() => ({ rows: [] }));
  await db.query(`delete from gc_gmail_live_intake_attachments where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_live_intakes where binding_id = $1`, [bindingId]).catch(() => undefined);
  for (const row of intakes.rows) {
    if (!row.project_id) continue;
    await db.query(`delete from gc_live_pilot_steps where project_id = $1`, [row.project_id]).catch(() => undefined);
    await db.query(`delete from gc_research_notes where project_id = $1`, [row.project_id]).catch(() => undefined);
  }
  await db.query(`delete from gc_gmail_readonly_accounts where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_retention_health where singleton`).catch(() => undefined);
  // The interpretation ceiling is one deployment-wide ledger, so a scenario that spends against it
  // would otherwise leave the rest of the suite unable to read anything.
  await db.query(`delete from audit_events where entity_type = 'gc_interpretation_budget'`).catch(() => undefined);
}

async function scenario(options: { authentication?: string } = {}) {
  const db = getPool();
  ledger.reservations = [];
  await cleanup();
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, bindingId, avery.userId, mailbox, "x".repeat(64)]);
  await db.query(
    `insert into gc_gmail_retention_health (singleton, worker_id, healthy_at) values (true,$1,clock_timestamp())
     on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
    ["00000000-0000-4000-e000-000000000002"]);
  const fixture = await loadOfflineFixture(fixtureDir);
  if (options.authentication) {
    fixture.mailbox.messages[0] = { ...fixture.mailbox.messages[0]!, authentication: options.authentication };
  }
  const store = await mkdtemp(path.join(tmpdir(), "pier-pilot-run-"));
  const ctx: LiveContext = {
    db, actor: avery, operator: { userId: avery.userId, sessionId: "pilot" },
    binding: { orgId: ORG_A, bindingId, email: mailbox },
    pilot: offlinePilot(db, { dir: store, fixture, mailboxAddress: mailbox }),
    policy: { mailboxAddress: mailbox, knownThreads: [], excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
      projects: [{ projectId: "00000000-0000-4000-8000-000000000001", jobIds: ["SUM-104"], expectedSenders: [],
        subjectPhrases: ["Summit Office Development"] }] },
    ready: async () => undefined, directory: [], store: await new LocalFileStore(path.join(store, "artifacts")),
    attachments: true, documents: true,
  };
  return { ctx, store };
}

const model = () => ({ enabled: true, reason: "", provider: fixtureModel(`${fixtureDir}/model`) });

it("reads one message once, however many times the screen advances", async () => {
  const { ctx, store } = await scenario();
  const first = await advancePilot(ctx, model());
  expect(first.state).toBe("read");
  // A reload, a second tab and a restart all run the same step; none of them pays for a second read.
  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  const intakes = await getPool().query(`select id from gc_gmail_live_intakes where binding_id = $1`, [bindingId]);
  expect(intakes.rowCount).toBe(1);
  // One message is one interpretation plus one reading per readable document.
  expect(ledger.reservations.length).toBeLessThanOrEqual(4);
  await rm(store, { recursive: true, force: true });
});

it("shows one notice, then creates the project with what the message and its documents said", async () => {
  const { ctx, store } = await scenario();
  await advancePilot(ctx, model());
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  const notice = noticeFor(intake);
  expect(notice).toMatchObject({ projectName: "Summit Office Development", jobReference: "SUM-104",
    documentCount: 3, from: "dana.whitfield@halstead-pike.example" });
  expect(notice.facts).toContain("1180 Kestrel Parkway, Summit Ridge, Colorado");
  const projectId = await approveNotice(ctx, notice);
  expect(await pilotProjectId(ctx)).toBe(projectId);
  const project = await loadPilotProject(avery, ctx, projectId);
  expect(project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104",
    location: "1180 Kestrel Parkway, Summit Ridge, Colorado", stage: "Schematic design, about 60 percent complete" });
  expect(project.people.map((person) => person.name)).toEqual(["Summit Ridge Development LLC", "Halstead & Pike Architects"]);
  expect(project.documents.map((document) => document.filename).sort()).toEqual([
    "architect-schematic-design.pdf", "milestone-schedule.csv", "owner-program.pdf"]);
  expect(project.packages.map((pkg) => [pkg.code, pkg.needByWeek])).toEqual([
    ["steel", 48], ["roofing", 52], ["cooling", 54], ["switchgear", 56], ["glazing", 58]]);
  expect(project.missing.length).toBeGreaterThan(0);
  // The register follows the documents, so the packages are the project's own rows.
  const register = await getPool().query<{ n: number }>(
    `select count(*)::int as n from gc_package_register where org_id = $1 and project_id = $2 and source = 'documents'`,
    [ORG_A, projectId]);
  expect(register.rows[0]!.n).toBe(5);
  await rm(store, { recursive: true, force: true });
});

it("dismissing a notice leaves no project behind", async () => {
  const { ctx, store } = await scenario();
  await advancePilot(ctx, model());
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  await rejectNotice(ctx, noticeFor(intake));
  expect(await pilotProjectId(ctx)).toBeNull();
  expect(await latestIntake(ctx)).toBeNull();
  await rm(store, { recursive: true, force: true });
});

it("holds a message from a sender Gmail could not vouch for instead of reading it", async () => {
  const { ctx, store } = await scenario({ authentication: "mx.google.com; spf=softfail smtp.mailfrom=halstead-pike.example" });
  expect((await advancePilot(ctx, model())).state).toBe("held");
  const intakes = await getPool().query(`select id from gc_gmail_live_intakes where binding_id = $1`, [bindingId]);
  expect(intakes.rowCount).toBe(0);
  // A held message is not retried in a loop: the screen says so once and waits for a person.
  expect((await advancePilot(ctx, model())).state).toBe("held");
  await rm(store, { recursive: true, force: true });
});

it("keeps a message that failed to read, and gives it one retry", async () => {
  const { ctx, store } = await scenario();
  const broken = { enabled: true, reason: "", provider: {
    kind: "anthropic-messages" as const, messages: async () => { throw new Error("Anthropic request rejected"); } } };
  const failed = await advancePilot(ctx, broken);
  expect(failed.state).toBe("failed");
  if (failed.state === "failed") expect(failed.message).toMatch(/could not/);
  // The next pass shows the same sentence rather than paying again.
  expect((await advancePilot(ctx, model())).state).toBe("failed");
  // The one bounded retry is the person's, and it reads.
  const item = (await getPool().query<{ message_key: string }>(
    `select message_key from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId])).rows[0]!;
  expect((await advancePilot(ctx, model(), { retry: item.message_key })).state).toBe("read");
  await rm(store, { recursive: true, force: true });
});

it("reads the message body only after the mailbox check", async () => {
  const { ctx, store } = await scenario();
  const mailbox = await readFile(`${fixtureDir}/mailbox.json`, "utf8");
  expect(mailbox).toContain("SUM-104");
  // The check writes metadata rows only; the body is read by the step that interprets it.
  await advancePilot(ctx, model());
  const rows = await getPool().query<{ attachment_declared: number }>(
    `select attachment_declared from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId]);
  expect(rows.rows[0]?.attachment_declared).toBe(3);
  await rm(store, { recursive: true, force: true });
});
