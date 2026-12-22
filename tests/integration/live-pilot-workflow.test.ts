import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { closePool, getPool } from "../../src/server/db/pool";
import { latestIntake, noticeFor } from "../../src/server/live-pilot/brief";
import { advancePilot } from "../../src/server/live-pilot/advance";
import { fixtureModel } from "../../src/server/live-pilot/offline-model";
import { loadOfflineFixture, offlinePilot } from "../../src/server/live-pilot/offline-pilot";
import { approveNotice } from "../../src/server/live-pilot/steps";
import { checkPilotMailbox, listPilotMailbox } from "../../src/server/live-pilot/mailbox";
import { loadPilotWork } from "../../src/server/live-pilot/register";
import {
  editInquiry, prepareInquiries, prepareQuestions, readReplies, rejectInquiry, sendInquiry, sendQuestion,
} from "../../src/server/live-pilot/work";
import { readTradeDirectoryCsv } from "../../src/server/gc-intake/trade-directory";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { exportPilotRegisterCsv } from "../../src/server/live-pilot/register-csv";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { LocalFileStore } from "../../src/server/storage/object-store";
import { ORG_B, sam } from "./helpers";

/**
 * The procurement work on the one screen, from an approved project to the exported register: Pier
 * prepares the inquiries itself, a person approves, edits or declines them, the replies are read and
 * compared without anybody opening the mail, the schedule moves when a trade moves, and the question
 * that settles the change is the one thing the screen asks for.
 *
 * The whole run is one job because a project is never deleted: its audit trail is immutable, so a suite
 * that made a second project of the same name would be testing a refusal, not the work. Everything is a
 * fixture — the mailbox, the model answers and the trade directory — and nothing reaches a provider.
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

const bindingId = "00000000-0000-4000-d000-000000000102";
const binding = { orgId: ORG_B, bindingId };
const mailbox = "pilot-inbox@northbank.example";
const fixtureDir = "tests/fixtures/live-pilot";

afterAll(async () => {
  // The run leaves a mailbox binding and a retention lease behind; another file's fixture inserts the
  // lease as a singleton, so this one removes what it made before the pool closes.
  const db = getPool();
  await db.query(`delete from gc_gmail_readonly_accounts where binding_id = $1`, [bindingId]).catch(() => undefined);
  await db.query(`delete from gc_gmail_retention_health where singleton`).catch(() => undefined);
  await closePool();
});

async function scenario() {
  const db = getPool();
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

const model = () => ({ enabled: true, reason: "", provider: fixtureModel(`${fixtureDir}/model`) });

/** The mailbox's own clock is throttled so a reload cannot hammer it; a test moves it on by hand. */
async function lookAtMailbox(ctx: LiveContext) {
  await getPool().query(`update gc_live_pilot_mailbox_checks set checked_at = now() - interval '2 minutes'
    where binding_id = $1`, [bindingId]);
  await checkPilotMailbox(ctx);
  return listPilotMailbox(ctx);
}

/** A scripted reply is filed a second after the send, so the reading waits for it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_100));

it("carries one job from the prepared inquiries to the exported register", async () => {
  const { ctx, store } = await scenario();
  // A project arrives and a person approves it once.
  await advancePilot(ctx, model());
  const intake = await latestIntake(ctx);
  if (!intake) throw new Error("no intake");
  const projectId = await approveNotice(ctx, noticeFor(intake));

  // Pier prepares the inquiries itself: one per approved firm on each package, preferred firms first.
  expect(await prepareInquiries(ctx, projectId, model())).toBe(6);
  const prepared = await loadPilotWork(ctx, projectId);
  expect(prepared.inquiries.map((inquiry) => [inquiry.packageCode, inquiry.company, inquiry.status])).toEqual([
    ["cooling", "Coldwater Mechanical Systems", "prepared"],
    ["glazing", "Vireo Glazing Systems", "prepared"],
    ["roofing", "Northpeak Roofing and Envelope", "prepared"],
    ["steel", "Kestrel Iron Works LLC", "prepared"],
    ["steel", "Ridgeline Steel Fabricators", "prepared"],
    ["switchgear", "Loomis Electric and Switchgear", "prepared"],
  ]);
  const steel = prepared.inquiries.filter((inquiry) => inquiry.packageCode === "steel");
  expect(steel[0]!.asked).toContain("lead time in weeks");
  expect(steel[0]!.returnBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  // Preparing is not sending: nothing has left the mailbox and nothing is answered.
  expect(prepared.answers).toEqual([]);

  // One firm is declined and is never prepared again; one inquiry's wording is changed before it goes.
  const glazing = prepared.inquiries.find((inquiry) => inquiry.packageCode === "glazing")!;
  await rejectInquiry(ctx, projectId, glazing.id);
  expect((await loadPilotWork(ctx, projectId)).inquiries.map((inquiry) => inquiry.company))
    .not.toContain("Vireo Glazing Systems");
  expect(await prepareInquiries(ctx, projectId, model())).toBe(0);
  const roofing = prepared.inquiries.find((inquiry) => inquiry.packageCode === "roofing")!;
  await editInquiry(ctx, projectId, roofing.id, `${roofing.bodyText}\r\n\r\nPlease copy our estimator.`);
  expect((await loadPilotWork(ctx, projectId)).inquiries.find((inquiry) => inquiry.id === roofing.id)!.bodyText)
    .toContain("copy our estimator");

  // Approve and send the two steel requests and the switchgear one, exactly as the screen offers them.
  const elec = prepared.inquiries.find((inquiry) => inquiry.packageCode === "switchgear")!;
  // A send that refuses before it is tried leaves the message a draft on the screen, not a phantom "sent":
  // nothing left the building, so it is still the person's to approve and send.
  const banned = { ...ctx, directory: ctx.directory.map((contact) => ({ ...contact, address: "nobody@example.invalid" })) };
  await expect(sendInquiry(banned, projectId, elec.id)).rejects.toThrow(/not an approved exact send/);
  const refused = await loadPilotWork(ctx, projectId);
  expect(refused.inquiries.find((inquiry) => inquiry.id === elec.id)!.status).toBe("prepared");
  expect(refused.inquiries.filter((inquiry) => inquiry.packageCode === "switchgear"))
    .toHaveLength(1);
  await sendInquiry(ctx, projectId, steel[0]!.id);
  await sendInquiry(ctx, projectId, steel[1]!.id);
  await sendInquiry(ctx, projectId, elec.id);
  await settle();
  const mailboxView = await lookAtMailbox(ctx);
  expect(mailboxView.items.filter((item) => item.kind === "inquiry_reply").map((item) => item.disposition))
    .toEqual(["known", "known", "known"]);
  expect(await readReplies(ctx, projectId, model(), mailboxView)).toEqual({ recorded: 3, failed: 0 });
  // A reload and a second tab read the same mailbox again and record nothing twice.
  expect(await readReplies(ctx, projectId, model(), mailboxView)).toEqual({ recorded: 0, failed: 0 });
  expect(await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx))).toEqual({ recorded: 0, failed: 0 });

  const answered = await loadPilotWork(ctx, projectId);
  // Each answer is recorded against its own request and read into the facts the register compares.
  const steelAnswers = answered.answers.find((pkg) => pkg.packageCode === "steel")!;
  expect(steelAnswers.offers.map((offer) => [offer.company, offer.leadWeeks, offer.price?.amount]))
    .toEqual([["Kestrel Iron Works LLC", 34, "1240"], ["Ridgeline Steel Fabricators", 32, "1380"]]);
  // Two firms that excluded different work are not compared on price; each is stated as it was written.
  expect(steelAnswers.comparison).toBe("not_like_for_like");
  expect(steelAnswers.comparisonNote).toContain("not compared");
  // The gaps the answers left are named rather than filled in.
  expect(steelAnswers.offers.every((offer) => offer.gaps.length === 0 || offer.gaps.every((gap) => gap.length > 0)))
    .toBe(true);

  // The schedule carries the week the plan puts the steel on site, from the reply and the milestone.
  const schedule = answered.schedule.find((line) => line.packageCode === "steel")!;
  expect(schedule.needByWeek).toBe(48);
  expect(schedule.week).toBe(50);
  expect(schedule.note).toBe("Lands in project week 50, 2 weeks past project week 48.");
  // One line per package: two firms on steel never make two schedules for it.
  expect(answered.schedule.filter((line) => line.packageCode === "steel")).toHaveLength(1);
  // A package whose release waits on another one is not given a week it cannot support.
  const switchgear = answered.schedule.find((line) => line.packageCode === "switchgear")!;
  expect(switchgear.week).toBeNull();
  expect(switchgear.state).toBe("dependency");
  expect(switchgear.note).toBe("The plan starts this after Packaged cooling equipment and air handling, "
    + "so it has no week yet.");

  // The steel is late and the figure is an estimate, so one question is prepared and nothing was sent.
  expect(await prepareQuestions(ctx, projectId)).toBeGreaterThanOrEqual(1);
  const asked = await loadPilotWork(ctx, projectId);
  const question = asked.items.find((item) => item.state === "open")!;
  expect(question.who).toBe("Kestrel Iron Works LLC");
  // The item says what was asked, not the email's subject line, which a person already knows.
  expect(question.text).toBe("Structural steel framing and steel deck · what would make the lead time "
    + "a commitment");
  expect(asked.change).toBeNull();

  await sendQuestion(ctx, projectId, question.id);
  // One question at a time: while that one is out and unanswered, Pier does not draft the next.
  expect(await prepareQuestions(ctx, projectId)).toBe(0);
  await settle();
  await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx));

  // The trade moved the lead from 34 to 40 weeks: week 50 becomes week 56, and one card says so.
  const moved = await loadPilotWork(ctx, projectId);
  expect(moved.schedule.find((line) => line.packageCode === "steel")).toMatchObject({ week: 56, exposureWeeks: 8 });
  expect(moved.items.find((item) => item.id === question.id)?.state).toBe("answered");
  expect(await prepareQuestions(ctx, projectId)).toBe(1);
  const card = (await loadPilotWork(ctx, projectId)).change;
  expect(card).not.toBeNull();
  expect(card!.toWeek).toBe(56);
  expect(card!.whatChanged).toBe("Kestrel Iron Works LLC moved from 34 to 40 weeks: project week 50 becomes project week 56.");
  expect(card!.means).toContain("project week 56, 8 weeks after it is needed in project week 48");
  expect(card!.unknown).toContain("alternate mill");
  expect(card!.recommends).toContain("in writing");
  // The question that settles it carries the trade's own condition, not a template.
  expect(card!.question).toContain("36-week rolling position");
  expect(card!.question).toContain("project week 56");

  // Approving and sending that question brings the alternate mill answer, and the record moves again.
  await sendQuestion(ctx, projectId, card!.followupId);
  await settle();
  await readReplies(ctx, projectId, model(), await lookAtMailbox(ctx));
  const settled = await loadPilotWork(ctx, projectId);
  expect(settled.schedule.find((line) => line.packageCode === "steel")).toMatchObject({ week: 52, exposureWeeks: 4 });
  expect(settled.items.every((item) => item.state === "answered")).toBe(true);
  expect(settled.change).toBeNull();

  // The register the screen links to is the register the job holds, with the week the record states.
  const workspace = await loadGcWorkspace(sam, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  // The download a person is offered says what the screen says, in the words a job sheet uses.
  const labels = new Map(moved.schedule.map((line) => [line.packageCode, line.label] as const));
  const csv = exportPilotRegisterCsv(workspace, labels,
    new Map(moved.schedule.map((line) => [line.packageCode, line] as const)));
  const [header, ...rows] = csv.split("\r\n");
  expect(header).toBe("Package,Status,Need-by week,Lead time (weeks),Forecast week,Against the need,"
    + "Reply asked by,Reply received,Next action,Owner,Decision,Release readiness");
  const steelRow = rows.find((line) => line.startsWith("Structural steel framing and steel deck"))!.split(",");
  expect(steelRow[header!.split(",").indexOf("Need-by week")]).toBe("48");
  // The lead time beside the week is the one that week was computed from — the accepted revision, not the
  // first answer's 34 — and it is the figure the screen's Schedule states for the same package.
  const scheduleLine = moved.schedule.find((line) => line.packageCode === "steel")!;
  expect(steelRow[header!.split(",").indexOf("Lead time (weeks)")]).toBe(String(scheduleLine.leadWeeks));
  expect(steelRow[header!.split(",").indexOf("Lead time (weeks)")]).not.toBe("34");
  expect(steelRow[header!.split(",").indexOf("Forecast week")]).toBe(String(scheduleLine.week));
  // The exposure sentence is the screen's own, quoted because it carries a comma.
  expect(steelRow.join(",")).toContain(scheduleLine.note);
  // Nothing on the download asks a person to read an id, a digest or a rule version.
  expect(csv).not.toMatch(/package_id|approval_digest|rule_version|transport|forecast_revision_id|[0-9a-f]{32}/);

  await rm(store, { recursive: true, force: true });
});
