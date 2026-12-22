import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { closePool, getPool } from "../../src/server/db/pool";
import { latestIntake, noticeFor } from "../../src/server/live-pilot/brief";
import { advancePilot } from "../../src/server/live-pilot/advance";
import { loadOfflineFixture, offlinePilot } from "../../src/server/live-pilot/offline-pilot";
import { approveNotice } from "../../src/server/live-pilot/steps";
import { checkPilotMailbox, listPilotMailbox } from "../../src/server/live-pilot/mailbox";
import { loadPilotWork } from "../../src/server/live-pilot/register";
import { exportPilotRegisterCsv, pilotRegisterHeader, pilotRegisterRows } from "../../src/server/live-pilot/register-csv";
import { pilotHistory } from "../../src/server/live-pilot/history";
import { pilotCopy } from "../../src/server/live-pilot/copy";
import {
  prepareInquiries, prepareQuestions, readReplies, sendInquiry, sendQuestion,
} from "../../src/server/live-pilot/work";
import { readTradeDirectoryCsv } from "../../src/server/gc-intake/trade-directory";
import { LocalFileStore } from "../../src/server/storage/object-store";
import { ORG_B, sam } from "./helpers";
import { recordedModel } from "./recorded-model";

/**
 * The pilot run on what the live model really answered, twice (tests/fixtures/live-model/round-4a and
 * round-4b, the two supervised runs of the head that went to the pilot). The project email, the four
 * documents, every reply a trade sends are the provider's own stored answers,
 * each reply read the way the pilot reads it: the first replies plain, the replies to a question as
 * follow-ups. Nothing reaches a provider and nobody types a takeoff. The model marks some stated lead times
 * and prices "uncertain" when the trade puts a condition on them; the run holds that a conditional figure
 * still moves the forecast, is shown with its condition and is never taken for a commitment.
 */
const ledger = vi.hoisted(() => ({ reservations: [] as number[] }));

vi.mock("../../src/server/gc-intake/interpretation-budget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/server/gc-intake/interpretation-budget")>();
  // The ceiling is one deployment-wide ledger and another file halts it, so this file counts its own
  // reservations instead of spending them.
  return {
    ...actual,
    reserveInterpretationBudget: async (_actor: unknown, worstCaseMicros: number) => {
      ledger.reservations.push(worstCaseMicros);
      return "00000000-0000-4000-9000-00000000c0df";
    },
    releaseInterpretationBudget: async () => undefined,
    haltInterpretationBudget: async () => undefined,
  };
});

/**
 * A stored document's artifact id comes from the mailbox binding and an artifact can never be deleted, so
 * each round reads the email through a binding of its own.
 */
const bindingIds = { "round-4a": "00000000-0000-4000-d000-000000000104",
  "round-4b": "00000000-0000-4000-d000-000000000105", "round-5": "00000000-0000-4000-d000-000000000106",
  "busy-reads": "00000000-0000-4000-d000-000000000107", "bounded-reads": "00000000-0000-4000-d000-000000000108",
  "busy-message": "00000000-0000-4000-d000-000000000109" } as const;
let bindingId: string = bindingIds["round-4a"];
let binding = { orgId: ORG_B, bindingId };
const mailbox = "pilot-inbox@northbank.example";
const fixtureDir = "tests/fixtures/live-pilot";

const created: string[] = [];

/** The projects another file of this run left for the same email, so this run can approve it again. */
async function earlierProjects() {
  const { rows } = await getPool().query<{ id: string }>(
    `select id from projects where org_id = $1 and (job_reference = 'SUM-104' or name = 'Summit Office Development')`, [ORG_B]);
  created.push(...rows.map((row) => row.id));
}

async function cleanup() {
  const db = getPool();
  const tables = ["gc_gmail_live_inbox_items", "gc_live_pilot_mailbox_checks", "gc_live_pilot_attempts",
    "gc_gmail_live_intake_attachments", "gc_gmail_live_intakes", "gc_gmail_test_inquiries"];
  const intakes = await db.query<{ project_id: string | null }>(
    `select project_id from gc_gmail_live_intakes where binding_id = $1`, [bindingId]).catch(() => ({ rows: [] }));
  for (const row of intakes.rows) {
    if (!row.project_id) continue;
    created.push(row.project_id);
    await db.query(`delete from gc_live_pilot_steps where project_id = $1`, [row.project_id]).catch(() => undefined);
    await db.query(`delete from gc_research_notes where project_id = $1`, [row.project_id]).catch(() => undefined);
  }
  for (const table of tables) await db.query(`delete from ${table} where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_readonly_accounts where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_retention_health where singleton`).catch(() => undefined);
  // A project is never deleted, and a second one with the same name or job reference is refused by design,
  // so the project this run made is set aside, and its documents go, for the next file that approves the
  // same email.
  if (created.length) {
    await db.query(`update projects set name = name || ' (recorded run)', job_reference = null
      where org_id = $1 and id = any($2::uuid[])`, [ORG_B, created]).catch(() => undefined);
    const documents = await db.query<{ artifact_id: string }>(
      `select artifact_id from gc_project_documents where org_id = $1 and project_id = any($2::uuid[])`,
      [ORG_B, created]).catch(() => ({ rows: [] }));
    await db.query(`delete from gc_document_readings where org_id = $1 and project_id = any($2::uuid[])`, [ORG_B, created]).catch(() => undefined);
    await db.query(`delete from gc_project_documents where org_id = $1 and project_id = any($2::uuid[])`, [ORG_B, created]).catch(() => undefined);
    const artifacts = documents.rows.map((row) => row.artifact_id);
    if (artifacts.length) await db.query(`delete from artifacts where org_id = $1 and id = any($2::uuid[])`, [ORG_B, artifacts]).catch(() => undefined);
    created.length = 0;
  }
}

afterAll(async () => {
  await cleanup();
  await closePool();
});

async function scenario() {
  const db = getPool();
  await earlierProjects();
  await cleanup();
  ledger.reservations = [];
  await db.query(`delete from gc_gmail_live_inbox_items where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_test_inquiries where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1') on conflict do nothing`, [ORG_B, bindingId, sam.userId, mailbox, "x".repeat(64)]);
  await db.query(
    `insert into gc_gmail_retention_health (singleton, worker_id, healthy_at) values (true,$1,clock_timestamp())
     on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
    ["00000000-0000-4000-e000-000000000003"]);
  const fixture = await loadOfflineFixture(fixtureDir);
  const store = await mkdtemp(path.join(tmpdir(), "pier-pilot-work-"));
  const ctx: LiveContext = {
    db, actor: sam, operator: { userId: sam.userId, sessionId: "pilot" },
    binding: { orgId: ORG_B, bindingId, email: mailbox },
    pilot: offlinePilot(db, { dir: store, fixture, mailboxAddress: mailbox, binding }),
    policy: { mailboxAddress: mailbox, knownThreads: [], excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
      projects: [{ projectId: "00000000-0000-4000-8000-000000000001", jobIds: ["SUM-104"], expectedSenders: [],
        subjectPhrases: ["Summit Office Development"] }] },
    ready: async () => undefined,
    directory: readTradeDirectoryCsv(await readFile("docs/demo/summit/trade-directory.csv")),
    store: await new LocalFileStore(path.join(store, "artifacts")), attachments: true, documents: true,
  };
  return { ctx, store };
}

const rounds = ["round-4a", "round-4b", "round-5"] as const;

/** The mailbox's own clock is throttled so a reload cannot hammer it; a test moves it on by hand. */
async function lookAtMailbox(ctx: LiveContext) {
  await getPool().query(`update gc_live_pilot_mailbox_checks set checked_at = now() - interval '2 minutes'
    where binding_id = $1`, [bindingId]);
  await checkPilotMailbox(ctx);
  return listPilotMailbox(ctx);
}

/** A scripted reply is filed a second after the send, so the reading waits for it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_100));

it.each(rounds)("carries the real answers of %s from the project email to the steel at week 52", async (round) => {
  bindingId = bindingIds[round];
  binding = { orgId: ORG_B, bindingId };
  const recorded = recordedModel(`tests/fixtures/live-model/${round}`);
  const model = () => ({ enabled: true, reason: "", provider: recorded.provider });
  const { ctx, store } = await scenario();
  // Detect, read and notice: one pass over the mailbox reads the email and the four documents.
  await advancePilot(ctx, model());
  expect(recorded.used.filter((name) => name.startsWith("reader/")).sort()).toEqual([
    "reader/architect-schematic-design.pdf", "reader/milestone-schedule.csv", "reader/milestone-schedule.pdf", "reader/owner-program.pdf"]);
  expect(recorded.used).toContain("email/project-email");
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  const notice = noticeFor(intake);
  expect(notice).toMatchObject({ projectName: "Summit Office Development", jobReference: "SUM-104", documentCount: 4 });

  // One approval makes the project; its packages, weeks and open items are the documents', not typed.
  const projectId = await approveNotice(ctx, notice);
  const register = await getPool().query<{ code: string; need: number; release: number; dependsOn: string | null; source: string }>(
    `select package_code as code, need_by_week as need, release_week as release, depends_on as "dependsOn", source
       from gc_package_register where project_id = $1 order by package_code`, [projectId]);
  expect(register.rows).toEqual([
    { code: "cooling", need: 54, release: 24, dependsOn: null, source: "documents" },
    { code: "glazing", need: 58, release: 30, dependsOn: "steel", source: "documents" },
    { code: "roofing", need: 52, release: 30, dependsOn: "steel", source: "documents" },
    { code: "steel", need: 48, release: 16, dependsOn: null, source: "documents" },
    { code: "switchgear", need: 56, release: 26, dependsOn: "cooling", source: "documents" },
  ]);

  // Pier prepares the inquiries itself, from the documents' own facts.
  expect(await prepareInquiries(ctx, projectId, model())).toBe(6);
  const prepared = await loadPilotWork(ctx, projectId);
  const scopes = { steel: "Structural steel framing and steel deck", roofing: "Roof assembly and roof accessories",
    cooling: "Packaged cooling equipment and air handling", switchgear: "Main electrical switchgear and distribution",
    glazing: "Unitized curtain wall and storefront glazing" } as const;
  const needs = { steel: "week 48 (29 November 2027)", roofing: "week 52 (27 December 2027)",
    cooling: "week 54 (10 January 2028)", switchgear: "week 56 (24 January 2028)", glazing: "week 58 (7 February 2028)" } as const;
  expect(prepared.inquiries).toHaveLength(6);
  for (const inquiry of prepared.inquiries) {
    const code = inquiry.packageCode as keyof typeof scopes;
    const text = inquiry.bodyText.replaceAll("\r\n", "\n");
    const times = (pattern: RegExp) => (text.match(pattern) ?? []).length;
    // Each package's own scope, as the owner program states it, and nothing added to it.
    expect(text, code).toContain(`Scope: ${scopes[code]}\n`);
    expect(text, code).not.toMatch(/erect|install/i);
    expect(text, code).toContain(`Required on site: Project ${needs[code]}`);
    // No file, line, reconciliation wording or placeholder reaches the trade.
    expect(text, code).not.toMatch(/\.(pdf|csv)\b|\bline \d+|conflict|disagree|reconcil|[<>]|\d{4}-\d{2}-\d{2}/i);
    // Each statement once.
    expect(times(/RFQ/g), code).toBe(1);
    expect(times(/preliminary lead time and an indicative budget/g), code).toBe(1);
    expect(times(/Design status/g), code).toBeLessThanOrEqual(1);
    const references = [...text.matchAll(/^- ([A-Z]{2}-\d+)\b/gm)].map((match) => match[1]);
    expect(new Set(references).size, code).toBe(references.length);
    // The questions the reply reader reads back are all there, and the card lists them in plain words.
    for (const label of ["Lead weeks:", "Lead basis:", "Certainty:", "Exclusions:", "Price (optional, indicative only):"]) {
      expect(text, code).toContain(`\n${label} `);
    }
    expect(inquiry.asked, code).toHaveLength(5);
    expect(inquiry.attachments.length, code).toBeGreaterThan(0);
    expect(text, code).toContain(", and the project documents are attached.");
  }
  const steelBody = prepared.inquiries.find((inquiry) => inquiry.packageCode === "steel")!.bodyText;
  expect(steelBody.match(/ST-02/g)).toHaveLength(1);
  const steel = prepared.inquiries.filter((inquiry) => inquiry.packageCode === "steel");
  expect(steel.map((inquiry) => inquiry.company)).toEqual(["Kestrel Iron Works LLC", "Ridgeline Steel Fabricators"]);
  expect(prepared.answers).toEqual([]);
  await sendInquiry(ctx, projectId, steel[0]!.id);
  await sendInquiry(ctx, projectId, steel[1]!.id);
  await settle();
  const mailboxView = await lookAtMailbox(ctx);
  expect(await readReplies(ctx, projectId, model(), mailboxView)).toEqual({ recorded: 2, failed: 0 });
  expect(recorded.used).toEqual(expect.arrayContaining(["replies/steel-a-initial", "replies/steel-b-initial"]));

  // The first answer: 34 weeks from a week-16 release lands in week 50, against a need in week 48.
  const answered = await loadPilotWork(ctx, projectId);
  expect(answered.answers.find((pkg) => pkg.packageCode === "steel")!.offers.map((offer) => [offer.company, offer.leadWeeks, offer.price?.amount]))
    .toEqual([["Kestrel Iron Works LLC", 34, "1240"], ["Ridgeline Steel Fabricators", 32, "1380"]]);
  expect(answered.schedule.find((line) => line.packageCode === "steel")).toMatchObject({
    needByWeek: 48, week: 50, exposureWeeks: 2, leadWeeks: 34, conditional: false });

  // The steel is late and the figure an estimate: one question, approved and sent, brings the revision.
  expect(await prepareQuestions(ctx, projectId)).toBeGreaterThanOrEqual(1);
  let drafted = await loadPilotWork(ctx, projectId);
  // A draft written in the old wording is written again while nobody has approved it, and only then.
  const stale = drafted.items.find((item) => item.state === "open")!;
  await ctx.db.query("alter table gc_gmail_test_followups disable trigger gc_gmail_followup_guard");
  await ctx.db.query(`update gc_gmail_test_followups set envelope = jsonb_set(envelope, '{bodyText}',
    to_jsonb('Following your last message, the steel is forecast late. The record has 34 weeks, recorded as estimate.'::text)) where id = $1`, [stale.id]);
  await ctx.db.query("alter table gc_gmail_test_followups enable trigger gc_gmail_followup_guard");
  expect(await prepareQuestions(ctx, projectId)).toBe(1);
  drafted = await loadPilotWork(ctx, projectId);
  expect(drafted.items.filter((item) => item.state === "open")).toHaveLength(1);
  expect(drafted.items.some((item) => item.id === stale.id)).toBe(false);
  expect((await ctx.db.query("select 1 from audit_events where event_type = 'followup_draft_prepared_again' and entity_id = $1", [stale.id])).rowCount).toBe(1);
  // Preparing again changes nothing once the wording is current.
  expect(await prepareQuestions(ctx, projectId)).toBe(0);
  const question = drafted.items.find((item) => item.state === "open")!;
  // A draft nobody approved has asked nothing: it has no date it was asked and is not shown as waiting.
  expect(question.askedOn).toBeNull();
  const firstQuestion = drafted.questions.find((item) => item.id === question.id)!.bodyText;
  expect(firstQuestion).toMatch(/^Hello \w+,\r\n\r\n/);
  expect(firstQuestion).not.toMatch(/The record has|recorded as|\.\.\.|\(gap /);
  // A question that finds the mailbox busy was never submitted: it is not marked uncertain and goes out once asked again.
  const releaseQuestion = await holdMailbox();
  await expect(sendQuestion(ctx, projectId, question.id)).rejects.toThrow(/mailbox operation in progress/);
  await releaseQuestion();
  const notSubmitted = await ctx.db.query<{ status: string; attempt_id: string | null }>(
    "select status, attempt_id from gc_gmail_test_followups where id = $1", [question.id]);
  expect(notSubmitted.rows[0]!.attempt_id).toBeNull();
  expect(["draft", "approved"]).toContain(notSubmitted.rows[0]!.status);
  await sendQuestion(ctx, projectId, question.id);
  await settle();
  // Once approved, a question is what was approved: another pass does not write it again.
  expect(await prepareQuestions(ctx, projectId)).toBe(0);
  const sent = await ctx.db.query<{ bodyText: string }>("select envelope->>'bodyText' as \"bodyText\" from gc_gmail_test_followups where id = $1", [question.id]);
  expect(sent.rows[0]!.bodyText).toBe(firstQuestion);
  // A reply that arrived before the question was asked answers the request, so it does not mark the question as
  // arrived; the question's own reply, which arrives after it, does.
  const asked = await ctx.db.query<{ inquiry_id: string; approved_at: Date }>(
    "select inquiry_id, approved_at from gc_gmail_test_followups where id = $1", [question.id]);
  await ctx.db.query(
    `insert into gc_gmail_live_inbox_items (org_id, binding_id, message_key, provider_message_id, thread_id, kind, disposition,
        reason, sender, subject, received_at, inquiry_id, expires_at)
     select org_id, binding_id, repeat('cd', 32), 'earlier-reply', thread_id, kind, disposition, reason, sender, subject,
        $3::timestamptz - interval '1 hour', inquiry_id, expires_at
       from gc_gmail_live_inbox_items where binding_id = $1 and inquiry_id = $2 limit 1`,
    [bindingId, asked.rows[0]!.inquiry_id, asked.rows[0]!.approved_at]);
  const early = await loadPilotWork(ctx, projectId);
  expect(early.items.find((item) => item.id === question.id)!.replyArrivedOn).toBeNull();
  await ctx.db.query("delete from gc_gmail_live_inbox_items where binding_id = $1 and message_key = repeat('cd', 32)", [bindingId]);
  const view = await lookAtMailbox(ctx);
  const arrived = await loadPilotWork(ctx, projectId);
  expect(arrived.items.find((item) => item.id === question.id)!.replyArrivedOn).not.toBeNull();
  await readReplies(ctx, projectId, model(), view);
  const moved = await loadPilotWork(ctx, projectId);
  // A reply that repeats the price and changes only the lead time and the exclusions leaves the price as it was.
  expect(moved.answers.find((pkg) => pkg.packageCode === "steel")!.offers[0]!.price).toMatchObject({ amount: "1240", previous: null });
  expect(moved.schedule.find((line) => line.packageCode === "steel")).toMatchObject({ week: 56, exposureWeeks: 8, leadWeeks: 40 });
  expect(await prepareQuestions(ctx, projectId)).toBe(1);
  const card = (await loadPilotWork(ctx, projectId)).change;
  expect(card).not.toBeNull();
  expect(card!.whatChanged).toBe("Kestrel Iron Works LLC moved from 34 to 40 weeks: project week 50 becomes project week 56.");
  expect(card!.means).toContain("project week 56, 8 weeks after it is needed in project week 48");

  // The question about the alternate mill brings the 36-week position: week 52, still 4 weeks late.
  await sendQuestion(ctx, projectId, card!.followupId);
  await settle();
  await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx));
  const settled = await loadPilotWork(ctx, projectId);
  expect(settled.schedule.find((line) => line.packageCode === "steel")).toMatchObject({ week: 52, exposureWeeks: 4, leadWeeks: 36, conditional: true });
  // The 36 weeks is the trade's estimate, never a commitment. Where the model marked it conditional, the
  // condition is on the screen with it; it moved the forecast all the same and is not ignored.
  const kestrel = settled.answers.find((pkg) => pkg.packageCode === "steel")!.offers.find((offer) => offer.company === "Kestrel Iron Works LLC")!;
  expect([kestrel.leadWeeks, kestrel.certainty]).toEqual([36, "estimate"]);
  expect(kestrel.condition).toMatch(/confirm|mill|column|position/i);
  const firms = settled.answers.find((pkg) => pkg.packageCode === "steel")!.offers;
  expect(firms.map((offer) => [offer.company, offer.leadWeeks, offer.price?.amount, offer.gaps.includes("no lead time"), offer.gaps.includes("no price")]))
    .toEqual([["Kestrel Iron Works LLC", 36, "1325", false, false], ["Ridgeline Steel Fabricators", 32, "1380", false, false]]);
  // The price moved with the lead time: the 36 weeks came with USD 1,325 per ton, so that is the price on
  // the card, the earlier 1240 beside it, and the exclusions are the alternate route's own.
  expect(kestrel.price).toEqual({ amount: "1325", currency: "USD", basis: "per ton", condition: expect.stringMatching(/mill|confirm|position|route/i), previous: { amount: "1240", currency: "USD", basis: "per ton" } });
  expect(pilotCopy.work.price(kestrel.price!.amount, kestrel.price!.currency, kestrel.price!.basis, kestrel.price!.previous))
    .toBe("USD 1325 per ton, up from 1240");
  // What the firm leaves out stands; what the alternate mill route also leaves out is shown beside it.
  expect(kestrel.exclusions).toMatch(/erection labor/i);
  expect(kestrel.exclusions).toMatch(/fireproofing/i);
  expect(kestrel.exclusions).not.toMatch(/galvanizing/);
  expect(kestrel.laterExclusions).toMatch(/galvanizing/i);
  expect(kestrel.condition).not.toMatch(/\.\.\.|\(gap |\u2026/);
  expect(settled.answers.find((pkg) => pkg.packageCode === "steel")!.comparisonNote).not.toMatch(/^Nobody has answered/);
  expect(settled.items.find((item) => item.id === question.id)).toMatchObject({ state: "answered" });
  expect(settled.items.find((item) => item.id === question.id)!.askedOn).not.toBeNull();
  const ridgeline = firms.find((offer) => offer.company === "Ridgeline Steel Fabricators")!;
  expect(ridgeline.price).toMatchObject({ amount: "1380", previous: null });
  expect(settled.answers.find((pkg) => pkg.packageCode === "steel")!.comparison).toBe("not_like_for_like");
  // Every answer is the one stored for that read: the first replies plain, the replies to a question as follow-ups.
  expect(recorded.used).toEqual(expect.arrayContaining([
    "replies/steel-a-initial", "replies/steel-b-initial", "replies/steel-a-revised-lead.followup", "replies/steel-a-alternate-confirmed.followup"]));

  // The rest of the job, as King's live run had it: the other four firms answer too, so all six first
  // replies and Kestrel's 40 and 36 weeks are on the record. The screen, the register download and the
  // history then have to say the same thing about every firm.
  for (const inquiry of prepared.inquiries.filter((item) => item.packageCode !== "steel")) await sendInquiry(ctx, projectId, inquiry.id);
  await settle();
  // A pass reads at most three replies, so the screen's next tick reads the last one.
  expect(await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx))).toEqual({ recorded: 3, failed: 0 });
  expect(await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx))).toEqual({ recorded: 1, failed: 0 });
  await prepareQuestions(ctx, projectId);
  const whole = await loadPilotWork(ctx, projectId);
  const rows = pilotRegisterRows(whole);
  const history = pilotHistory(whole);
  const row = (firm: string) => {
    const found = rows.find((cells) => cells[1] === firm);
    expect(found, firm).toBeDefined();
    return Object.fromEntries(pilotRegisterHeader.map((name, index) => [name, found![index]]));
  };
  // One row for each firm asked, none of them unread, and no one firm's answer on another's row.
  expect(rows).toHaveLength(6);
  expect(rows.map((cells) => cells[0])).not.toContain("Trade package (not yet interpreted)");
  expect(row("Kestrel Iron Works LLC")).toMatchObject({ Status: "Late", "Lead time (weeks)": 36, "Forecast week": 52,
    "Against the need": "Lands in project week 52, 4 weeks past project week 48.", "Stated as": "Estimate" });
  expect(row("Ridgeline Steel Fabricators")).toMatchObject({ Status: "On time", "Lead time (weeks)": 32, "Forecast week": 48,
    "Against the need": "Lands in project week 48, in time." });
  // Switchgear gave 30 weeks and waits on cooling, which is released first.
  expect(row("Loomis Electric and Switchgear")).toMatchObject({ Status: "Waiting on another package", "Lead time (weeks)": 30, "Forecast week": "" });
  expect(whole.schedule.find((line) => line.packageCode === "switchgear")).toMatchObject({ leadWeeks: 30, week: null, state: "dependency" });
  expect(row("Loomis Electric and Switchgear")["Against the need"]).toMatch(/starts this after .*cooling/i);
  // Round 4a's and 4b's Vireo readings stored no refusal (nothing at all, or a lead time promised once the
  // mock-up is named), so they read as no lead time given; the live reading's "will not commit" reads as declined.
  expect(row("Vireo Glazing Systems")).toMatchObject({ Status: round === "round-5" ? "Declined" : "No lead time given",
    "Lead time (weeks)": "", "Forecast week": "" });
  // A reading that kept the firm's own condition shows it, so "gave no lead time" is never all a person is told.
  if (round === "round-4b") expect(row("Vireo Glazing Systems")["Not confirmed"]).toMatch(/commit to a lead time after the mock-up requirement/);
  if (round === "round-5") {
    expect(whole.answers.find((pkg) => pkg.packageCode === "glazing")!.comparisonNote).toBe("The firm declined to quote this package.");
    expect(whole.schedule.find((line) => line.packageCode === "glazing")).toMatchObject({ state: "declined" });
    expect(history.map((entry) => entry.line)).toContain("Vireo Glazing Systems declined to quote.");
  }
  // The file, the screen's answers and the history agree about every firm.
  for (const offer of whole.answers.flatMap((pkg) => pkg.offers)) {
    const cells = row(offer.company);
    expect(cells["Lead time (weeks)"], offer.company).toBe(offer.leadWeeks ?? "");
    expect(cells["Forecast week"], offer.company).toBe(offer.week ?? "");
    expect(cells["Against the need"], offer.company).toBe(offer.scheduleNote);
    expect(history.map((entry) => entry.line), offer.company).toContain(pilotCopy.history.sent(offer.company,
      whole.inquiries.find((card) => card.id === offer.inquiryId)!.label));
    if (offer.week !== null) expect(cells.Status, offer.company).toBe((offer.exposureWeeks ?? 0) > 0 ? "Late" : "On time");
  }
  // Nothing in the file is a word the screen does not use.
  const csv = exportPilotRegisterCsv(whole);
  expect(csv).not.toMatch(/approval|not yet interpreted|Not read|baseline|package relationship|waits on\b.*fact/i);
  // The history tells the same story in the same words: every firm asked, each answer, and the glazing decline.
  expect(history.filter((entry) => /^Asked .* about the /.test(entry.line))).toHaveLength(6);
  expect(history.map((entry) => entry.line)).toContain("Loomis Electric and Switchgear answered.");
  // Both questions to Kestrel are in the history, asked and answered, each naming the firm and the package.
  expect(history.filter((entry) => /^Asked Kestrel Iron Works LLC a follow-up on the structural steel/i.test(entry.line))).toHaveLength(2);
  expect(history.filter((entry) => /^Kestrel Iron Works LLC answered the follow-up on the structural steel/i.test(entry.line))).toHaveLength(2);
  expect(history.map((entry) => entry.line).join("\n")).not.toMatch(/Still open|Answered:/);
  await cleanup();
  await rm(store, { recursive: true, force: true });
});

/**
 * King's third live run lost two replies: while one pass was reading, an overlapping pass (a reload, a
 * second tab) found the mailbox busy and the reply was recorded as a failed attempt, then skipped for good.
 * A busy mailbox is not an attempt. These hold that for the reads and for the sends, on the live round-5
 * readings, with the mailbox's lock held the way the other pass holds it.
 */
async function openJob(round: "busy-reads" | "bounded-reads") {
  bindingId = bindingIds[round];
  binding = { orgId: ORG_B, bindingId };
  const recorded = recordedModel("tests/fixtures/live-model/round-5");
  const model = () => ({ enabled: true, reason: "", provider: recorded.provider });
  const { ctx, store } = await scenario();
  await advancePilot(ctx, model());
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  const projectId = await approveNotice(ctx, noticeFor(intake));
  expect(await prepareInquiries(ctx, projectId, model())).toBe(6);
  const prepared = await loadPilotWork(ctx, projectId);
  return { ctx, store, projectId, recorded, model, prepared };
}

/** The other pass: a second session holding the mailbox's lock until released. */
async function holdMailbox() {
  const client = await getPool().connect();
  await client.query("select pg_advisory_lock(hashtextextended($1, 0))", ["piers-offline-mailbox"]);
  return async () => {
    await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", ["piers-offline-mailbox"]);
    client.release();
  };
}

const attemptRows = async () => (await getPool().query<{ outcome: string }>(
  "select outcome from gc_live_pilot_attempts where binding_id = $1 and message_key <> ''", [bindingId])).rows;

it("a busy mailbox is not an attempt: no reply is lost, no send is repeated", async () => {
  const { ctx, store, projectId, recorded, model, prepared } = await openJob("busy-reads");
  const inquiries = prepared.inquiries;
  // A send that finds the mailbox busy was never submitted: it is released, not marked uncertain, and goes out once asked again.
  const release = await holdMailbox();
  await expect(sendInquiry(ctx, projectId, inquiries[0]!.id)).rejects.toThrow(/mailbox operation in progress/);
  const held = await getPool().query<{ status: string; attempt_id: string | null }>(
    "select status, attempt_id from gc_gmail_test_inquiries where id = $1", [inquiries[0]!.id]);
  expect(held.rows[0]!.attempt_id).toBeNull();
  expect(["draft", "approved"]).toContain(held.rows[0]!.status);
  await release();
  for (const inquiry of inquiries) await sendInquiry(ctx, projectId, inquiry.id);
  const sent = await getPool().query<{ status: string }>(
    "select status from gc_gmail_test_inquiries where project_id = $1", [projectId]);
  expect(sent.rows.map((row) => row.status)).toEqual(Array(6).fill("provider_accepted"));
  await settle();
  const mailboxView = await lookAtMailbox(ctx);

  // With the mailbox busy every reply is deferred: nothing is recorded as an attempt, nothing is paid for.
  const releaseAgain = await holdMailbox();
  expect(await readReplies(ctx, projectId, model(), mailboxView)).toEqual({ recorded: 0, failed: 0 });
  expect(await attemptRows()).toEqual([]);
  expect(recorded.used.filter((name) => name.startsWith("replies/"))).toEqual([]);
  // The replies are in the mailbox and unread, and no screen says nobody answered.
  const waiting = await loadPilotWork(ctx, projectId);
  expect(waiting.inquiries.every((card) => card.replyArrivedOn !== null)).toBe(true);
  const rows = pilotRegisterRows(waiting);
  expect(rows).toHaveLength(6);
  for (const cells of rows) {
    expect(cells[2]).toBe("Reply arrived, not read yet");
    expect(cells[8]).toBe(pilotCopy.work.replyArrivedNote);
  }
  expect(pilotHistory(waiting).filter((entry) => /reply arrived and Pier could not read it yet/.test(entry.line))).toHaveLength(6);
  expect(pilotHistory(waiting).map((entry) => entry.line).join("\n")).not.toMatch(/answered\./);
  await releaseAgain();

  // Two overlapping passes with six replies waiting: all six are recorded, each read and paid for once.
  let total = 0;
  for (let round = 0; round < 6 && total < 6; round += 1) {
    const view = await lookAtMailbox(ctx);
    const passes = await Promise.all([readReplies(ctx, projectId, model(), view), readReplies(ctx, projectId, model(), view)]);
    total += passes.reduce((sum, pass) => sum + pass.recorded, 0);
    expect(passes.every((pass) => pass.failed === 0)).toBe(true);
  }
  expect(total).toBe(6);
  const replies = recorded.used.filter((name) => name.startsWith("replies/"));
  expect(replies).toHaveLength(6);
  expect(new Set(replies).size).toBe(6);
  expect(await attemptRows()).toEqual([]);
  const answered = await loadPilotWork(ctx, projectId);
  expect(answered.inquiries.every((card) => card.status === "answered" && card.replyArrivedOn === null)).toBe(true);

  // A further reply on a thread that already has an answer, which Pier has not read, is still said to have arrived.
  const target = answered.inquiries[0]!;
  await getPool().query(
    `insert into gc_gmail_live_inbox_items (org_id, binding_id, message_key, provider_message_id, thread_id, kind, disposition,
        reason, sender, subject, received_at, inquiry_id, expires_at)
     select org_id, binding_id, repeat('ab', 32), 'later-reply', thread_id, kind, disposition, reason, sender, subject,
        now(), inquiry_id, expires_at
       from gc_gmail_live_inbox_items where binding_id = $1 and inquiry_id = $2 limit 1`, [bindingId, target.id]);
  const later = await loadPilotWork(ctx, projectId);
  expect(later.inquiries.find((card) => card.id === target.id)).toMatchObject({ status: "answered" });
  expect(later.inquiries.find((card) => card.id === target.id)!.replyArrivedOn).not.toBeNull();
  expect(pilotHistory(later).map((entry) => entry.line)).toContain(pilotCopy.history.replyUnread(target.company));
  expect(pilotRegisterRows(later).find((cells) => cells[1] === target.company)![11]).toBe("Open the reply in the mailbox");
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1 and message_key = repeat('ab', 32)", [bindingId]);
  await cleanup();
  await rm(store, { recursive: true, force: true });
});

it("a failure before the model is called is tried again by itself; a failure after it has a small fixed limit", async () => {
  const { ctx, store, projectId, recorded, model, prepared } = await openJob("bounded-reads");
  for (const inquiry of prepared.inquiries) await sendInquiry(ctx, projectId, inquiry.id);
  await settle();
  const view = await lookAtMailbox(ctx);

  // The mailbox could not be reached before anything was read: no attempt is kept, the next pass reads it.
  const unreachable = { ...ctx, pilot: { ...ctx.pilot, liveTest: async () => { throw new Error("Gmail provider unavailable"); } } } as LiveContext;
  expect(await readReplies(unreachable, projectId, model(), view)).toEqual({ recorded: 0, failed: 0 });
  expect(await attemptRows()).toEqual([]);
  // A Gmail outage answered with a server error is the same: nothing is spent on the reply.
  const outage = { ...ctx, pilot: { ...ctx.pilot, liveTest: async () => {
    throw Object.assign(new Error("Gmail provider response rejected"), { status: 503 }); } } } as LiveContext;
  expect(await readReplies(outage, projectId, model(), view)).toEqual({ recorded: 0, failed: 0 });
  expect(await attemptRows()).toEqual([]);
  // A rate limit, brief or not, spends nothing; a refused credential spends nothing and tells the screen the mailbox needs a person.
  const refusing = (status: number, reason?: string) => ({ ...ctx, pilot: { ...ctx.pilot, liveTest: async () => {
    throw Object.assign(new Error("Gmail provider response rejected"), { status, reason }); } } }) as LiveContext;
  for (const error of [refusing(429), refusing(403, "rateLimitExceeded")]) {
    expect(await readReplies(error, projectId, model(), view)).toEqual({ recorded: 0, failed: 0 });
    expect(await attemptRows()).toEqual([]);
  }
  await getPool().query(`update gc_live_pilot_mailbox_checks set trouble_since = null, trouble_needs_person = false where binding_id = $1`, [bindingId]);
  expect(await readReplies(refusing(401), projectId, model(), view)).toEqual({ recorded: 0, failed: 0 });
  expect(await attemptRows()).toEqual([]);
  expect((await listPilotMailbox(ctx)).trouble).toBe(true);
  await lookAtMailbox(ctx);

  // Without the model key nothing is read and no reply spends a try.
  expect(await readReplies(ctx, projectId, { enabled: false, reason: "needs the key" }, view)).toEqual({ recorded: 0, failed: 0 });
  expect(await attemptRows()).toEqual([]);

  // The mailbox's own trouble: a busy mailbox and a brief outage say nothing; one that needs a person says so at
  // once, a long outage says so after several minutes, and the next good check clears it.
  const failingWith = (message: string) => ({ ...ctx, pilot: { ...ctx.pilot,
    pollRetained: async () => { throw new Error(message); } } }) as LiveContext;
  const age = () => getPool().query(`update gc_live_pilot_mailbox_checks set checked_at = now() - interval '2 minutes'
    where binding_id = $1`, [bindingId]);
  const troubled = async () => (await listPilotMailbox(ctx)).trouble;
  await age();
  await expect(checkPilotMailbox(failingWith("Gmail mailbox operation in progress"))).rejects.toThrow();
  await expect(checkPilotMailbox(failingWith("Gmail provider unavailable"))).rejects.toThrow();
  expect(await troubled()).toBe(false);
  await getPool().query(`update gc_live_pilot_mailbox_checks set trouble_since = now() - interval '6 minutes' where binding_id = $1`, [bindingId]);
  expect(await troubled()).toBe(true);
  await lookAtMailbox(ctx);
  expect(await troubled()).toBe(false);
  await age();
  await expect(checkPilotMailbox(failingWith("The Gmail credential could not be opened"))).rejects.toThrow();
  expect(await troubled()).toBe(true);
  await lookAtMailbox(ctx);
  expect(await troubled()).toBe(false);
  // Gmail no longer accepts the saved place in the mailbox: that is not a good check.
  await age();
  expect(await checkPilotMailbox({ ...ctx, pilot: { ...ctx.pilot, pollRetained: async () => "rebaseline_required" } } as unknown as LiveContext))
    .toEqual({ checked: true, added: 0 });
  expect(await troubled()).toBe(true);
  await lookAtMailbox(ctx);
  expect(await troubled()).toBe(false);
  // A mailbox that was never connected is said from the account itself.
  expect((await listPilotMailbox({ ...ctx, operator: { ...ctx.operator, userId: "00000000-0000-4000-8000-0000000000aa" } } as LiveContext)).trouble).toBe(true);

  // The model fails after it was called each time: every reply gets two paid tries and then is left alone.
  let calls = 0;
  const failing = { enabled: true, reason: "", provider: { kind: "anthropic-messages" as const,
    messages: async () => { calls += 1; throw new Error("Anthropic call failed: usage unknown"); } } };
  for (let pass = 0; pass < 6; pass += 1) await readReplies(ctx, projectId, failing, await lookAtMailbox(ctx));
  expect(calls).toBe(12);
  expect((await attemptRows()).map((row) => row.outcome)).toEqual(Array(6).fill("failed"));
  expect(await readReplies(ctx, projectId, failing, await lookAtMailbox(ctx))).toEqual({ recorded: 0, failed: 0 });
  expect(calls).toBe(12);
  expect(await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx))).toEqual({ recorded: 0, failed: 0 });
  expect(recorded.used.filter((name) => name.startsWith("replies/"))).toEqual([]);

  // A reply Pier could not read is not an unanswered request: every screen says it arrived.
  const unread = await loadPilotWork(ctx, projectId);
  expect(unread.inquiries.every((card) => card.replyArrivedOn !== null && card.status === "sent")).toBe(true);
  expect(pilotRegisterRows(unread).every((cells) => cells[2] === "Reply arrived, not read yet")).toBe(true);
  expect(pilotHistory(unread).filter((entry) => /could not read it yet/.test(entry.line))).toHaveLength(6);
  await cleanup();
  await rm(store, { recursive: true, force: true });
});

it("a project message found while the mailbox is busy is read on a later pass, with no attempt spent", async () => {
  bindingId = bindingIds["busy-message"];
  binding = { orgId: ORG_B, bindingId };
  const recorded = recordedModel("tests/fixtures/live-model/round-5");
  const model = { enabled: true, reason: "", provider: recorded.provider };
  const { ctx, store } = await scenario();
  await lookAtMailbox(ctx);
  const release = await holdMailbox();
  expect(await advancePilot(ctx, model, {})).toEqual({ state: "quiet" });
  expect(await attemptRows()).toEqual([]);
  expect(recorded.used).toEqual([]);
  await release();
  expect((await advancePilot(ctx, model)).state).toBe("read");
  expect(await attemptRows()).toEqual([]);
  expect(recorded.used).toContain("email/project-email");
  await cleanup();
  await rm(store, { recursive: true, force: true });
});
