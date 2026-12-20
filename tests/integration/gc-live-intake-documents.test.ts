import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

/**
 * Both the body interpretation and the document reader settle against Pier's one aggregate ledger.
 * This file mocks the ledger's writes, as the other model-path tests do, so it never spends another
 * file's budget; the reservation each call asks for is still recorded and checked here.
 */
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async (_actor: unknown, micros: number) => {
    if (micros < 1 || micros > 6_000_000) throw new Error("Interpretation cost cannot be bounded");
    return `reservation-${micros}`;
  },
  releaseInterpretationBudget: async () => undefined,
  haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined,
}));

import { closePool, getPool } from "../../src/server/db/pool";
import { decideLiveIntake, recordLiveIntake } from "../../src/server/gc-intake/gmail-live-intake";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { getProjectDocumentation } from "../../src/server/project-intake/service";
import { avery, ORG_A, tempStore } from "./helpers";

beforeAll(() => undefined);
afterAll(() => undefined);
// A leaked healthy lease row makes a later suite's expiry case pass instead of refusing.
afterEach(async () => { await getPool().query("delete from gc_gmail_retention_health").catch(() => undefined); });

const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

const body = ["Project name: Summit Office Development", "Job reference: SUM-104",
  "Owner program and schedule attached."].join("\n");
const program = ["Summit Office Development", "Notice to proceed: 2027-01-04", ""].join("\n");
const schedule = ["Package,Description,Required on site", "switchgear,Main-tie-main switchgear,2027-09-20"].join("\n");

const files = [
  { filename: "owner-program.txt", mimeType: "text/plain", bytes: Buffer.from(program, "utf8") },
  { filename: "milestone-schedule.csv", mimeType: "text/csv", bytes: Buffer.from(schedule, "utf8") },
];

const envelope = (value: unknown) => ({
  id: `msg_${randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant",
  // The document reader serves haiku and the body interpretation serves sonnet; each re-checks it.
  model: "claude-haiku-4-5",
  stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(value) }],
  usage: { input_tokens: 120, output_tokens: 24 },
});

const emptyProject = {
  name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null,
};

const sonnet = (value: unknown) => ({ ...envelope(value), model: "claude-sonnet-4-6" });

/** The reader's two answers, then the body interpretation: the order `recordLiveIntake` calls them in. */
function provider() {
  return {
    kind: "anthropic-messages" as const,
    messages: vi.fn()
      .mockResolvedValueOnce(envelope({
        document_type: "program", project: { ...emptyProject, start_date: { line: 2, quote: "Notice to proceed: 2027-01-04", date: "2027-01-04" } },
        packages: [], information_needed: [],
      }))
      .mockResolvedValueOnce(envelope({
        document_type: "schedule", project: emptyProject,
        packages: [{
          label: "Main switchgear", code: "switchgear",
          scope: { line: 2, quote: "switchgear,Main-tie-main switchgear,2027-09-20", text: "Main-tie-main switchgear" },
          need_by: { line: 2, quote: "switchgear,Main-tie-main switchgear,2027-09-20", date: "2027-09-20" },
        }],
        information_needed: ["The schedule does not state a duration for switchgear procurement."],
      }))
      .mockResolvedValue(sonnet({ facts: [
        { field: "project_name", citations: [{ line: 1, quote: "Project name: Summit Office Development" }] },
        { field: "job_reference", citations: [{ line: 2, quote: "Job reference: SUM-104" }] },
      ] })),
  };
}

/** A connector stand-in: the tests never reach Gmail, and the digests are the real ones. */
function connector(mailbox: string, attachments: typeof files) {
  return {
    inspectTestMessage: async (_operator: unknown, messageId: string) => ({
      messageId, threadId: "thread-docs",
      labelIds: ["INBOX"],
      headers: [{ name: "From", value: "planner@design.example.invalid" },
        { name: "To", value: mailbox },
        { name: "Subject", value: "Summit documents for pricing" },
        { name: "Message-ID", value: "<summit-docs@design.example.invalid>" }],
    }),
    readTestText: async () => body,
    listTestAttachments: async () => attachments.map((file) => ({ filename: file.filename, mimeType: file.mimeType,
      size: file.bytes.length })),
    readTestAttachment: async (_operator: unknown, _metadata: unknown, part: { filename: string }) =>
      attachments.find((file) => file.filename === part.filename)!.bytes,
  };
}

async function scenario(attachments: typeof files = files, reuse?: { bindingId: string; mailbox: string }) {
  const db = getPool();
  const bindingId = reuse?.bindingId ?? randomUUID();
  const mailbox = reuse?.mailbox ?? `pilot-${bindingId}@example.invalid`;
  if (!reuse) {
    await db.query(
      `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
       values ($1,$2,$3,'sub',$4,$5,'1')`,
      [ORG_A, bindingId, avery.userId, mailbox, "x".repeat(64)]);
  }
  await db.query(`insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())
    on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
    [randomUUID()]);
  const fake = connector(mailbox, attachments);
  const ctx = {
    db, pilot: { liveTest: (run: (value: unknown) => Promise<unknown>) => run(fake) },
    operator: { userId: avery.userId, sessionId: "documents" },
    binding: { bindingId, orgId: ORG_A, email: mailbox },
    actor: avery, policy: { projects: [] }, ready: async () => undefined, attachments: true,
  } as unknown as LiveContext;
  return { ctx, bindingId, mailbox, store: await tempStore() };
}

it("classifies a message's attachments and attaches their cited readings to the project it creates", async () => {
  const x = await scenario();
  const model = provider();
  const recorded = await recordLiveIntake(x.ctx, { messageId: "msg-docs-1", bodySha256: digest(body) },
    { enabled: true, provider: model }, { documents: { enabled: true, provider: model } });

  // The body carries no package table at all: every package on this intake comes from a document.
  expect(recorded.packages.state).toBe("not_read");
  expect(recorded.readings).toMatchObject([
    { state: "read", filename: "owner-program.txt", reading: { documentType: "program" } },
    { state: "read", filename: "milestone-schedule.csv",
      reading: { documentType: "schedule", packages: [{ code: "switchgear", label: "Main switchgear" }] } },
  ]);
  expect(recorded.readingsSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(model.messages).toHaveBeenCalledTimes(3);

  const name = `Summit Documents ${randomUUID().slice(0, 8)}`;
  await expect(decideLiveIntake(x.ctx, recorded.id, { kind: "create", proposalSha256: recorded.sha256,
    packagesSha256: recorded.packagesSha256, readingsSha256: "0".repeat(64), name,
    jobReference: `SD-${randomUUID().slice(0, 6)}`, reason: "Wrong readings" }, x.store))
    .rejects.toThrow(/document readings are stale/);

  // Nothing durable is written before the decision: the bytes wait in the expiring pilot row. The
  // shared test database already holds the demo's own Summit documents, so this counts the change.
  const storedArtifacts = async () => (await getPool().query<{ n: number }>(
    "select count(*)::int as n from artifacts where org_id = $1 and original_filename in ('owner-program.txt','milestone-schedule.csv')",
    [ORG_A])).rows[0]!.n;
  const before = await storedArtifacts();

  const decision = await decideLiveIntake(x.ctx, recorded.id, { kind: "create", proposalSha256: recorded.sha256,
    packagesSha256: recorded.packagesSha256, readingsSha256: recorded.readingsSha256!, name,
    jobReference: `SD-${randomUUID().slice(0, 6)}`, reason: "Identity and documents match the message" }, x.store);
  expect(decision.documents).toBe(2);
  expect(await storedArtifacts()).toBe(before + 2);

  const project = await getProjectDocumentation(avery, decision.projectId!);
  expect(project.documents.map((document) => document.filename).sort())
    .toEqual(["milestone-schedule.csv", "owner-program.txt"]);
  expect(project.documents.every((document) => document.reading.state === "read")).toBe(true);
  const switchgear = project.register.packages.find((item) => item.code === "switchgear")!;
  expect(switchgear).toMatchObject({ label: "Main switchgear" });
  expect(switchgear.scope.state === "supported" ? switchgear.scope.evidence[0]!.document : null)
    .toBe("milestone-schedule.csv");
  expect(switchgear.needBy.state === "supported" ? switchgear.needBy.value.date : null).toBe("2027-09-20");
  // The program's own start date reaches the register from the second reading, not from the message.
  expect(project.register.startDate.state === "supported" ? project.register.startDate.value : null).toBe("2027-01-04");
  expect(project.register.informationNeeded.map((item) => item.text))
    .toContain("The schedule does not state a duration for switchgear procurement.");

  // Nothing is read twice: a second decision on the same intake is refused.
  await expect(decideLiveIntake(x.ctx, recorded.id, { kind: "reject", proposalSha256: recorded.sha256,
    packagesSha256: recorded.packagesSha256, readingsSha256: recorded.readingsSha256,
    reason: "Again" })).rejects.toThrow(/already has a decision/);

  await getPool().query("delete from gc_gmail_live_intakes where binding_id = $1", [x.bindingId]);
  // The lease row is shared by every suite: leaving it healthy makes a later file's expiry case pass.
  await getPool().query("delete from gc_gmail_retention_health");
  await closePool();
});

it("keeps two attachments with identical bytes apart on one decision", async () => {
  const same = Buffer.from(["Package,Description,Required on site", "cooling,Chilled water plant,2027-08-02"].join("\n"), "utf8");
  const x = await scenario([
    { filename: "schedule-north.csv", mimeType: "text/csv", bytes: same },
    { filename: "schedule-south.csv", mimeType: "text/csv", bytes: same },
  ]);
  const reading = {
    document_type: "schedule", project: emptyProject,
    packages: [{ label: "Chilled water plant", code: "cooling",
      need_by: { line: 2, quote: "cooling,Chilled water plant,2027-08-02", date: "2027-08-02" } }],
    information_needed: [],
  };
  const model = {
    kind: "anthropic-messages" as const,
    messages: vi.fn()
      .mockResolvedValueOnce(envelope(reading))
      .mockResolvedValueOnce(envelope(reading))
      .mockResolvedValue(sonnet({ facts: [
        { field: "project_name", citations: [{ line: 1, quote: "Project name: Summit Office Development" }] },
      ] })),
  };
  const recorded = await recordLiveIntake(x.ctx, { messageId: "msg-docs-2", bodySha256: digest(body) },
    { enabled: true, provider: model }, { documents: { enabled: true, provider: model } });
  const decision = await decideLiveIntake(x.ctx, recorded.id, { kind: "create", proposalSha256: recorded.sha256,
    packagesSha256: recorded.packagesSha256, readingsSha256: recorded.readingsSha256!,
    name: `Summit Duplicate ${randomUUID().slice(0, 8)}`, jobReference: `SD-${randomUUID().slice(0, 6)}`,
    reason: "Identity matches the message" }, x.store);

  // The two files share their bytes, so they must not share one deterministic artifact id.
  expect(decision.documents).toBe(2);
  const project = await getProjectDocumentation(avery, decision.projectId!);
  expect(project.documents.map((document) => document.filename).sort())
    .toEqual(["schedule-north.csv", "schedule-south.csv"]);
  expect(project.register.packages.find((item) => item.code === "cooling")).toBeDefined();

  await getPool().query("delete from gc_gmail_live_intakes where binding_id = $1", [x.bindingId]);
  await closePool();
});

it("reads a revised document once after the message that replaced it, and keeps the original as history", async () => {
  const revised = Buffer.from(["Package,Description,Required on site", "switchgear,Main-tie-main switchgear,2027-10-04"].join("\n"), "utf8");
  const scheduleReading = (date: string, quote: string) => ({
    document_type: "schedule", project: emptyProject,
    packages: [{ label: "Main switchgear", code: "switchgear",
      need_by: { line: 2, quote, date } }],
    information_needed: [],
  });
  const identity = () => sonnet({ facts: [
    { field: "project_name", citations: [{ line: 1, quote: "Project name: Summit Office Development" }] },
  ] });
  const readingOf = (date: string) => envelope(scheduleReading(date, `switchgear,Main-tie-main switchgear,${date}`));

  const first = await scenario([
    { filename: "milestone-schedule.csv", mimeType: "text/csv", bytes: Buffer.from(schedule, "utf8") },
  ]);
  const originalModel = { kind: "anthropic-messages" as const,
    messages: vi.fn().mockResolvedValueOnce(readingOf("2027-09-20")).mockResolvedValue(identity()) };
  const original = await recordLiveIntake(first.ctx, { messageId: "msg-rev-1", bodySha256: digest(body) },
    { enabled: true, provider: originalModel }, { documents: { enabled: true, provider: originalModel } });
  const created = await decideLiveIntake(first.ctx, original.id, { kind: "create", proposalSha256: original.sha256,
    packagesSha256: original.packagesSha256, readingsSha256: original.readingsSha256!,
    name: `Summit Revision ${randomUUID().slice(0, 8)}`, jobReference: `SR-${randomUUID().slice(0, 6)}`,
    reason: "First schedule" }, first.store);

  // The revision is a second message on the same thread and mailbox, decided against the project the
  // first one created, so the binding has to stay the same.
  const next = await scenario([
    { filename: "milestone-schedule.csv", mimeType: "text/csv", bytes: revised },
  ], { bindingId: first.bindingId, mailbox: first.mailbox });
  const revisionModel = { kind: "anthropic-messages" as const,
    messages: vi.fn().mockResolvedValueOnce(readingOf("2027-10-04")).mockResolvedValue(identity()) };
  const revision = await recordLiveIntake(next.ctx, { messageId: "msg-rev-2", bodySha256: digest(body) },
    { enabled: true, provider: revisionModel }, { documents: { enabled: true, provider: revisionModel } });
  expect(revision.readingsSha256).toMatch(/^[0-9a-f]{64}$/);

  await decideLiveIntake(first.ctx, revision.id, { kind: "link", proposalSha256: revision.sha256,
    packagesSha256: revision.packagesSha256, readingsSha256: revision.readingsSha256!,
    projectId: created.projectId!, supersedesIntakeId: original.id, reason: "Revised schedule" }, first.store);

  const project = await getProjectDocumentation(avery, created.projectId!);
  const switchgear = project.register.packages.find((item) => item.code === "switchgear")!;
  expect(switchgear.needBy.state === "supported" ? switchgear.needBy.value.date : null).toBe("2027-10-04");
  const replaced = project.documents.filter((document) => document.replacedBy !== null);
  expect(replaced.map((document) => document.filename)).toEqual(["milestone-schedule.csv"]);
  expect(project.documents).toHaveLength(2);

  await getPool().query("delete from gc_gmail_live_intakes where binding_id = $1", [first.bindingId]);
  await closePool();
});
