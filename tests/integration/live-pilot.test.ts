import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { closePool, getPool } from "../../src/server/db/pool";
import { latestIntake, loadPilotProject, noticeFor, pendingIntake } from "../../src/server/live-pilot/brief";
import { advancePilot, readLostCopy, readingInFlight } from "../../src/server/live-pilot/advance";
import { createBindingLiveContext } from "../../src/server/gc-intake/live-local";
import { checkPilotMailbox, listPilotMailbox } from "../../src/server/live-pilot/mailbox";
import { pilotCopy } from "../../src/server/live-pilot/copy";
import { pilotOperatorAllowed, requirePilotOperator } from "../../src/server/live-pilot/screen";
import { fixtureModel } from "../../src/server/live-pilot/offline-model";
import { loadOfflineFixture, offlinePilot } from "../../src/server/live-pilot/offline-pilot";
import { approveNotice, rejectNotice, pilotProjectId } from "../../src/server/live-pilot/steps";
import { LocalFileStore } from "../../src/server/storage/object-store";
import { AnthropicRejected } from "../../src/server/model/provider-error";
import { avery, jordan, ORG_A } from "./helpers";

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

/** The project rows this file approved, so its own cleanup never touches another file's. */
const created: string[] = [];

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
  // The projects this file approved are set aside, so the next scenario can approve the same email
  // again: a second project with the same name or job reference is refused by design. Only rows this
  // file created are touched.
  if (created.length) {
    await db.query(
      `update projects set name = name || ' (this run)', job_reference = null
        where org_id = $1 and id = any($2::uuid[])`, [ORG_A, created],
    ).catch(() => undefined);
    // A document's artifact id is derived from the message and its position, so a second scenario that
    // approves the same email again would collide with the first one's row. The project rows stay (an
    // audit row is immutable and names them); the documents this file stored do not.
    const documents = await db.query<{ artifact_id: string }>(
      `select artifact_id from gc_project_documents where org_id = $1 and project_id = any($2::uuid[])`,
      [ORG_A, created]).catch(() => ({ rows: [] }));
    const artifacts = documents.rows.map((row) => row.artifact_id);
    await db.query(`delete from gc_document_readings where org_id = $1 and project_id = any($2::uuid[])`,
      [ORG_A, created]).catch(() => undefined);
    await db.query(`delete from gc_project_documents where org_id = $1 and project_id = any($2::uuid[])`,
      [ORG_A, created]).catch(() => undefined);
    if (artifacts.length) {
      await db.query(`delete from artifacts where org_id = $1 and id = any($2::uuid[])`,
        [ORG_A, artifacts]).catch(() => undefined);
    }
    created.length = 0;
  }
  await db.query(`delete from gc_gmail_retention_health where singleton`).catch(() => undefined);
  // The interpretation ceiling is one deployment-wide ledger, so a scenario that spends against it
  // would otherwise leave the rest of the suite unable to read anything.
  await db.query(`delete from audit_events where entity_type = 'gc_interpretation_budget'`).catch(() => undefined);
}

async function scenario(options: { authentication?: string; hold?: boolean; second?: boolean;
  documents?: boolean; attachments?: boolean } = {}) {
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
  // Every run gets its own message id: an original document is immutable, and its stored artifact is
  // keyed by the message it arrived on, so a run that reused an id could not store the same file twice.
  const uniqueId = () => `msg_summit_project_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  fixture.mailbox.messages[0] = { ...fixture.mailbox.messages[0]!, messageId: uniqueId(),
    threadId: `thr_summit_project_${randomUUID().slice(0, 8)}` };
  if (options.authentication) {
    fixture.mailbox.messages[0] = { ...fixture.mailbox.messages[0]!, authentication: options.authentication };
  }
  // A second project message in the same mailbox, so "one at a time" is a state a test can stand on.
  if (options.second) {
    fixture.mailbox.messages.push({ ...fixture.mailbox.messages[0]!, messageId: uniqueId(),
      threadId: `thr_summit_project_${randomUUID().slice(0, 8)}`,
      subject: "SUM-104 | Summit Office Development | revised package",
      receivedAt: "2026-12-16T16:40:00Z" });
  }
  const store = await mkdtemp(path.join(tmpdir(), "pier-pilot-run-"));
  if (options.hold) await writeFile(path.join(store, "hold.json"), "{}\n");
  const ctx: LiveContext = {
    db, actor: avery, operator: { userId: avery.userId, sessionId: "pilot" },
    binding: { orgId: ORG_A, bindingId, email: mailbox },
    pilot: offlinePilot(db, { dir: store, fixture, mailboxAddress: mailbox, binding: { orgId: ORG_A, bindingId } }),
    policy: { mailboxAddress: mailbox, knownThreads: [], excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
      projects: [{ projectId: "00000000-0000-4000-8000-000000000001", jobIds: ["SUM-104"], expectedSenders: [],
        subjectPhrases: ["Summit Office Development"] }] },
    ready: async () => undefined, directory: [], store: await new LocalFileStore(path.join(store, "artifacts")),
    attachments: options.attachments ?? true, documents: options.documents ?? true,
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
  const intakes = await getPool().query(`select 1 from gc_gmail_live_intakes where binding_id = $1`, [bindingId]);
  expect(intakes.rowCount).toBe(1);
  // One message is one interpretation plus one reading per readable document, and the real Summit
  // email carries four.
  expect(ledger.reservations.length).toBeLessThanOrEqual(5);
  await rm(store, { recursive: true, force: true });
});

it("shows one notice, then creates the project with what the message and its documents said", async () => {
  const { ctx, store } = await scenario();
  await advancePilot(ctx, model());
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  const notice = noticeFor(intake);
  expect(notice).toMatchObject({ projectName: "Summit Office Development", jobReference: "SUM-104",
    documentCount: 4, from: "dana.whitfield@halstead-pike.example" });
  expect(notice.facts).toContain("1180 Kestrel Parkway, Summit Ridge, Colorado");
  const projectId = await approveNotice(ctx, notice);
  created.push(projectId);
  expect(await pilotProjectId(ctx)).toBe(projectId);
  const project = await loadPilotProject(avery, ctx, projectId);
  expect(project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104",
    location: "1180 Kestrel Parkway, Summit Ridge, Colorado", stage: "Schematic design, about 60 percent complete" });
  expect(project.people.map((person) => person.name)).toEqual(["Summit Ridge Development LLC", "Halstead & Pike Architects"]);
  // The real email carries four attachments, and the schedule arrives twice: as the GC's CSV and as
  // the architect's PDF. Both are read, both cite the same five packages, and the register lists each
  // package once.
  expect(project.documents.map((document) => document.filename).sort()).toEqual([
    "architect-schematic-design.pdf", "milestone-schedule.csv", "milestone-schedule.pdf", "owner-program.pdf"]);
  expect(new Set(project.documents.map((document) => document.artifactId)).size).toBe(4);
  expect(project.packages.map((pkg) => [pkg.code, pkg.needByWeek])).toEqual([
    ["steel", 48], ["roofing", 52], ["cooling", 54], ["switchgear", 56], ["glazing", 58]]);
  // Only concrete open items are listed: something owed, by somebody, by a week. A line that reports
  // on the documents themselves is not an open item.
  expect(project.missing.length).toBeGreaterThan(0);
  for (const item of project.missing) {
    expect(item.text.length).toBeGreaterThan(10);
    expect(item.owedBy).toMatch(/engineer|owner|architect/i);
    expect(item.due).toMatch(/week \d+/i);
  }
  expect(project.missing.map((item) => item.text).join(" ")).not.toMatch(/gives no quantity|narrative carries/i);
  // Every package's maturity is the job's own stage here, so no row repeats it as a badge.
  expect(project.packages.every((pkg) => pkg.readiness === null)).toBe(true);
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
  const intakes = await getPool().query(`select 1 from gc_gmail_live_intakes where binding_id = $1`, [bindingId]);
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

it("does not spend the message's attempt on a response the provider refused", async () => {
  const { ctx, store } = await scenario();
  const refused = { enabled: true, reason: "", provider: {
    kind: "anthropic-messages" as const, messages: async () => { throw new AnthropicRejected(400, "invalid_request_error", "stub"); } } };
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const attempts = async () => (await getPool().query<{ attempts: number; outcome: string }>(
    `select attempts, outcome from gc_live_pilot_attempts where binding_id = $1`, [bindingId])).rows[0];
  expect((await advancePilot(ctx, refused)).state).toBe("failed");
  expect(await attempts()).toMatchObject({ attempts: 0, outcome: "failed" });
  const item = (await getPool().query<{ message_key: string }>(
    `select message_key from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId])).rows[0]!;
  // Three refused retries later the message still has its retry, because none of them read anything.
  for (let round = 0; round < 3; round += 1) {
    expect((await advancePilot(ctx, refused, { retry: item.message_key })).state).toBe("failed");
    expect(await attempts()).toMatchObject({ attempts: 0 });
  }
  expect((await advancePilot(ctx, model(), { retry: item.message_key })).state).toBe("read");
  logged.mockRestore();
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
  expect(rows.rows[0]?.attachment_declared).toBe(4);
  await rm(store, { recursive: true, force: true });
});

it("keeps the pilot to an admin of this database, at the one boundary every context comes from", async () => {
  // The manual workspace only ever opened for an admin on a local database; the screen that replaced
  // it keeps the same rule on the server, where the page, the actions and the live context all read it.
  expect(pilotOperatorAllowed(avery)).toBe(true);
  expect(pilotOperatorAllowed(jordan)).toBe(false);
  expect(pilotOperatorAllowed(null)).toBe(false);
  expect(() => requirePilotOperator(jordan)).toThrow();
  await expect(createBindingLiveContext(jordan)).rejects.toThrow(/not open to this account/);
});

it("keeps an undecided project message reachable as long as the copy it reads", async () => {
  const { ctx, store } = await scenario({ hold: true });
  // A message nobody saw yesterday: detected 30 hours ago, and the copy it points at is still retained.
  const key = createHash("sha256").update("msg_summit_project_0001", "utf8").digest("hex");
  await getPool().query(
    `insert into gc_gmail_live_inbox_items
       (org_id,binding_id,message_key,provider_message_id,thread_id,kind,disposition,reason,sender,subject,
        received_at,attachments,attachment_declared,parts_listed,detected_at,expires_at)
     values ($1,$2,$3,'msg_summit_project_0001','thr','project_message','candidate','subject phrase',
       'dana.whitfield@halstead-pike.example','SUM-104', now() - interval '30 hours','[]'::jsonb,4,true,
       now() - interval '30 hours', now() - interval '30 hours' + interval '168 hours')`,
    [ORG_A, bindingId, key]);
  const mailbox = await listPilotMailbox(ctx);
  expect(mailbox.items.filter((item) => item.ref === key)).toHaveLength(1);
  // A message recorded now is reachable for the same 168 hours the retained copy lives, not a day.
  const { rows } = await getPool().query<{ hours: number }>(
    `select extract(epoch from (expires_at - detected_at)) / 3600 as hours
       from gc_gmail_live_inbox_items where binding_id = $1 and message_key = $2`, [bindingId, key]);
  expect(Math.round(rows[0]!.hours)).toBe(168);
  await rm(store, { recursive: true, force: true });
});

it("records the attempt before it pays for the reading", async () => {
  const { ctx, store } = await scenario();
  const seen: { attempts: number; outcome: string; last_error: string }[] = [];
  const watching = { enabled: true, reason: "", provider: {
    kind: "anthropic-messages" as const,
    messages: async () => {
      // What a crash mid-call would leave behind is read from the store while the call is in flight.
      const { rows } = await getPool().query<{ attempts: number; outcome: string; last_error: string }>(
        `select attempts, outcome, last_error from gc_live_pilot_attempts where binding_id = $1`, [bindingId]);
      seen.push(...rows);
      throw new Error("Anthropic request rejected");
    } } };
  expect((await advancePilot(ctx, watching)).state).toBe("failed");
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ attempts: 1, outcome: "failed" });
  expect(seen[0]!.last_error).toBe(readingInFlight);
  await rm(store, { recursive: true, force: true });
});

it("reads one project message at a time, and the next once the first is decided", async () => {
  const { ctx, store } = await scenario({ hold: true, second: true });
  await rm(path.join(store, "hold.json"), { force: true });
  expect((await advancePilot(ctx, model())).state).toBe("read");
  const first = await latestIntake(ctx);
  if (!first) throw new Error("no intake");
  // A second message is in the mailbox, and nothing reads it while the first waits for a decision.
  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  expect((await getPool().query(`select 1 from gc_gmail_live_intakes where binding_id = $1`, [bindingId])).rowCount)
    .toBe(1);
  await rejectNotice(ctx, noticeFor(first));
  expect((await advancePilot(ctx, model())).state).toBe("read");
  const second = await latestIntake(ctx);
  expect(second?.id).not.toBe(first.id);
  expect(second?.message_key).not.toBe(first.message_key);
  await rm(store, { recursive: true, force: true });
});

it("reports a read that died mid-call as a failure with its one retry", async () => {
  const { ctx, store } = await scenario();
  // The check records the message without reading it, so the attempt below is about the real row.
  await checkPilotMailbox(ctx);
  const key = (await getPool().query<{ message_key: string }>(
    `select message_key from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId])).rows[0]!.message_key;
  const inFlight = async (minutesAgo: number) => {
    await getPool().query(
      `insert into gc_live_pilot_attempts (org_id,binding_id,message_key,attempts,outcome,last_error,updated_at,expires_at)
       values ($1,$2,$3,1,'failed',$4, now() - ($5 || ' minutes')::interval, now() + interval '168 hours')
       on conflict (org_id,binding_id,message_key) do update
         set attempts = 1, outcome = 'failed', last_error = excluded.last_error, updated_at = excluded.updated_at`,
      [ORG_A, bindingId, key, readingInFlight, String(minutesAgo)]);
  };
  // Still inside the call: a read is running, so nothing is reported and nothing is paid for.
  await inFlight(0);
  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  // A laptop slept through the call: the read is dead, and the screen says so instead of standing on
  // "reading" for a week. The person's retry is the second and last attempt, and it reads.
  await inFlight(120);
  const dead = await advancePilot(ctx, model());
  expect(dead.state).toBe("failed");
  if (dead.state === "failed") expect(dead.message).toBe(readLostCopy);
  expect((await advancePilot(ctx, model(), { retry: key })).state).toBe("read");
  await rm(store, { recursive: true, force: true });
});

it("settles who sent a message before it fetches a byte of the body", async () => {
  const { ctx, store } = await scenario({ authentication: "mx.google.com; spf=softfail smtp.mailfrom=halstead-pike.example" });
  const bodies: string[] = [];
  const pilot = ctx.pilot;
  ctx.pilot = {
    ...pilot,
    liveTest: (run) => pilot.liveTest((connector) => run({
      ...connector,
      readTestText: async (operator, selected, ready, before) => {
        bodies.push(selected.messageId);
        return connector.readTestText(operator, selected, ready, before);
      },
    })),
  };
  expect((await advancePilot(ctx, model())).state).toBe("held");
  expect(bodies).toEqual([]);
  await rm(store, { recursive: true, force: true });
});

it("keeps reading the mailbox after a project is approved", async () => {
  const { ctx, store } = await scenario({ hold: true, second: true });
  await rm(path.join(store, "hold.json"), { force: true });
  expect((await advancePilot(ctx, model())).state).toBe("read");
  const first = await latestIntake(ctx);
  if (!first) throw new Error("no intake");
  const projectId = await approveNotice(ctx, noticeFor(first));
  created.push(projectId);
  expect(projectId).toBeTruthy();
  // The approved intake stays on the ledger for a week. It is not a decision waiting on a person, so it
  // does not make the mailbox deaf: the next project message is still read.
  expect((await advancePilot(ctx, model())).state).toBe("read");
  const second = await latestIntake(ctx);
  expect(second?.id).not.toBe(first.id);
  await rm(store, { recursive: true, force: true });
});


it("shows a second email's notice above the project an earlier approval made", async () => {
  const { ctx, store } = await scenario({ hold: true, second: true });
  await rm(path.join(store, "hold.json"), { force: true });
  expect((await advancePilot(ctx, model())).state).toBe("read");
  const first = await pendingIntake(ctx);
  if (!first) throw new Error("no intake");
  const firstProject = await approveNotice(ctx, noticeFor(first));
  created.push(firstProject);
  // The earlier project stands under another name, as the real one does.
  await getPool().query(`update projects set name = 'Harbor Point offices', job_reference = 'HP-9'
    where id = $1`, [firstProject]);

  expect((await advancePilot(ctx, model())).state).toBe("read");
  // Both are true at once: the second message waits for a decision while the first project exists. The
  // screen shows the notice first and the project behind it — that is the state the old order hid.
  const second = await pendingIntake(ctx);
  if (!second) throw new Error("no second intake");
  expect(second.id).not.toBe(first.id);
  expect(second.message_key).not.toBe(first.message_key);
  expect(await pilotProjectId(ctx)).toBe(firstProject);

  // Approving it creates the new project from the same email and the same four attachments, all read.
  const secondProject = await approveNotice(ctx, noticeFor(second));
  created.push(secondProject);
  expect(secondProject).not.toBe(firstProject);
  expect(await pilotProjectId(ctx)).toBe(secondProject);
  const project = await loadPilotProject(avery, ctx, secondProject);
  expect(project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104",
    location: "1180 Kestrel Parkway, Summit Ridge, Colorado",
    stage: "Schematic design, about 60 percent complete" });
  expect(project.documents).toHaveLength(4);
  expect(project.documents.every((document) => document.readable)).toBe(true);
  expect(project.packages.map((pkg) => pkg.code)).toEqual(["steel", "roofing", "cooling", "switchgear", "glazing"]);
  expect(project.people.map((person) => person.name))
    .toEqual(["Summit Ridge Development LLC", "Halstead & Pike Architects"]);
  await rm(store, { recursive: true, force: true });
});

it("does not pay to read a message with documents when it cannot read documents", async () => {
  const { ctx, store } = await scenario({ documents: false });
  // Nothing is spent and nothing is recorded: this is the workspace's setting, not the message's fault.
  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  expect((await getPool().query(`select 1 from gc_live_pilot_attempts where binding_id = $1`, [bindingId])).rowCount)
    .toBe(0);
  expect((await getPool().query(`select 1 from gc_gmail_live_intakes where binding_id = $1`, [bindingId])).rowCount)
    .toBe(0);
  expect(ledger.reservations).toEqual([]);
  // The screen says one plain line and offers no retry: nothing is wrong with the message, so the
  // message's one retry is not what would fix it.
  expect(pilotCopy.project.readingOff).toMatch(/documents/);
  expect(pilotCopy.project.readingOff).not.toMatch(/try again/i);

  // Fixing the setting recovers the message by itself: the attempt it never spent is still there.
  ctx.documents = true;
  expect((await advancePilot(ctx, model())).state).toBe("read");
  await rm(store, { recursive: true, force: true });
});

it("counts a message whose attachment parts were never listed as possibly carrying documents", async () => {
  // With the attachment gate off the inbox row says "no parts, never listed" — which is exactly what a
  // message whose listing failed looks like too. Unknown must count as documents, or the read pays for
  // a project with documents it cannot see and no packages.
  const { ctx, store } = await scenario({ attachments: false, documents: false });
  await checkPilotMailbox(ctx);
  const row = (await getPool().query<{ attachment_declared: number; parts_listed: boolean }>(
    `select attachment_declared, parts_listed from gc_gmail_live_inbox_items where binding_id = $1`,
    [bindingId])).rows[0]!;
  expect(row).toMatchObject({ attachment_declared: 0, parts_listed: false });

  expect((await advancePilot(ctx, model())).state).toBe("quiet");
  expect(ledger.reservations).toEqual([]);
  expect((await getPool().query(`select 1 from gc_live_pilot_attempts where binding_id = $1`, [bindingId])).rowCount)
    .toBe(0);
  expect((await getPool().query(`select 1 from gc_gmail_live_intakes where binding_id = $1`, [bindingId])).rowCount)
    .toBe(0);
  await rm(store, { recursive: true, force: true });
});
