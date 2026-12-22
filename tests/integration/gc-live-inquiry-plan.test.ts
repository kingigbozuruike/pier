import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { storeArtifact } from "../../src/server/artifacts/service";
import { getPool, withTx } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { approveLiveInquiry, sendLiveInquiry } from "../../src/server/gc-intake/gmail-live-test";
import { loadInquiryPlan, prepareLiveInquiries, refreshDraftInquiries, signOffLines } from "../../src/server/gc-intake/inquiry-plan";
import { parseTradeDirectory } from "../../src/server/gc-intake/trade-directory";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { LocalFileStore } from "../../src/server/storage/object-store";

import { avery, ORG_A } from "./helpers";

afterEach(async () => {
  // The retention lease is a singleton shared by every suite, so leave it clean behind us.
  await getPool().query("delete from gc_gmail_retention_health");
});

const bindingOf = (bindingId: string) => ({ bindingId, orgId: ORG_A, email: `pilot-${bindingId}@example.invalid` });

const cited = (line: number, quote: string, text: string | null = null) => ({ line, quote, text });
const reading = (packages: { code: string; label: string; scope: string }[]) => ({
  model: "claude-haiku-4-5", documentType: "schematic",
  project: { name: cited(1, "Summit Office Development"), jobReference: cited(2, "SUM-104"), location: null,
    owner: null, architect: null, startDate: null },
  packages: packages.map((pkg, index) => ({ code: pkg.code, label: pkg.label, scope: cited(10 + index, pkg.scope, pkg.scope),
    quantity: null, needBy: { ...cited(30, "week 48", null), date: null, week: 48, ambiguous: false },
    dependsOn: null, readiness: { ...cited(31, "schematic", null), state: "schematic" } })),
  informationNeeded: ["Structural steel framing: the documents state no quantity."],
});

const directory = parseTradeDirectory([
  { id: "steel-a", trade: "Structural steel", company: "Kestrel Iron Works LLC", address: "pilot+steel-a@example.invalid",
    packages: ["steel"], status: "approved", contactName: "Dale Brannigan", relationship: "Preferred, 6 jobs since 2021" },
  { id: "steel-b", trade: "Structural steel", company: "Ridgeline Steel Fabricators", address: "pilot+steel-b@example.invalid",
    packages: ["steel"], status: "approved", contactName: "Priya Raman", relationship: "Approved alternate" },
  { id: "steel-pending", trade: "Structural steel", company: "Pending Steel", address: "pilot+pending@example.invalid",
    packages: ["steel"], status: "pending", contactName: "Pat Pending", relationship: "Prospect" },
]);

/**
 * One project that was opened from a message whose attachments were read: its register cites structural
 * steel and cooling, so the prepare screen has two packages to plan and only one document to attach.
 */
async function seedProject() {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const root = await mkdtemp(path.join(os.tmpdir(), "pier-inquiry-plan-"));
  const store = new LocalFileStore(root);
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,job_reference,created_by) values ($1,$2,'Summit Office Development','SUM-104',$3)",
    [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query(`insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())
    on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`, [randomUUID()]);
  const bytes = Buffer.from("%PDF-1.7 Summit schematic design");
  const artifact = await withTx((tx) => storeArtifact(tx, store, avery, { projectId, kind: "project_document",
    filename: "architect-schematic-design.pdf", bytes }));
  const documentId = randomUUID();
  await db.query(`insert into gc_project_documents (id,org_id,project_id,artifact_id,source,created_by)
    values ($1,$2,$3,$4,'email',$5)`, [documentId, ORG_A, projectId, artifact.id, avery.userId]);
  const proposal = reading([{ code: "steel", label: "Structural steel framing",
    scope: "Structural steel framing for levels 1-9" },
    { code: "cooling", label: "Cooling equipment", scope: "Rooftop units and the chilled water plant" }]);
  await db.query(`insert into gc_document_readings
      (org_id,project_id,document_id,state,model,text_sha256,proposal,proposal_sha256,created_by)
    values ($1,$2,$3,'read','claude-haiku-4-5',$4,$5,$6,$7)`,
    [ORG_A, projectId, documentId, "f".repeat(64), proposal, canonicalHash(proposal), avery.userId]);
  return { binding, projectId, store, root, bytes, documentId };
}

/** The pilot connector is a stub: nothing leaves the process, but the raw message is captured. */
function context(seed: Awaited<ReturnType<typeof seedProject>>, captured: { raw?: string }): LiveContext {
  const connector = {
    sendTestMime: async (_operator: unknown, raw: string) => { captured.raw = raw; return { id: "sent-1", threadId: "thread-1" }; },
    inspectTestMessage: async () => { throw new Error("Sent copy is not read in this test"); },
  };
  return {
    db: getPool(), operator: { userId: avery.userId, sessionId: "plan-test" }, binding: seed.binding,
    policy: { mailboxAddress: seed.binding.email, projects: [], excludedLabels: [], knownThreads: [] },
    ready: async () => undefined, directory, actor: avery, store: seed.store,
    pilot: { liveTest: async (run: (instance: typeof connector) => Promise<unknown>) => run(connector) },
  } as unknown as LiveContext;
}

const model = { enabled: true };

it("plans a project's cited packages, prepares grounded inquiries, and sends only the documents it pinned", async () => {
  const seed = await seedProject();
  const ctx = context(seed, {});
  const plan = await loadInquiryPlan(ctx, seed.projectId, { modelReady: true, modelReason: "" });
  expect(plan.project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104" });
  expect(plan.packages.map((pkg) => pkg.code)).toEqual(["cooling", "steel"]);
  const steel = plan.packages.find((pkg) => pkg.code === "steel")!;
  expect(steel.scope).toBe("Structural steel framing for levels 1-9");
  expect(steel.scopeSource).toContain("architect-schematic-design.pdf · line 10");
  expect(steel.needBy).toBe("week 48");
  // The same need-by as a week, so the later baseline step opens prefilled instead of asking for it.
  expect(steel.needByWeek).toBe(48);
  expect(steel.readiness).toBe("schematic");
  expect(steel.attachments.map((item) => item.filename)).toEqual(["architect-schematic-design.pdf"]);
  // Preferred first, the alternate offered for a like-for-like comparison, and a pending firm never offered.
  expect(steel.contacts.map((contact) => [contact.id, contact.recommended]))
    .toEqual([["steel-a", true], ["steel-b", false]]);
  expect(steel.blocked).toBeNull();
  expect(plan.ready).toBe(true);

  const prepared = await prepareLiveInquiries(ctx, seed.projectId,
    [{ packageCode: "steel", contactId: "steel-a" }, { packageCode: "steel", contactId: "steel-b" }], model);
  expect(prepared.skipped).toEqual([]);
  expect(prepared.prepared.map((item) => item.recipient)).toEqual(["pilot+steel-a@example.invalid", "pilot+steel-b@example.invalid"]);
  const draft = prepared.prepared[0]!;
  expect(draft.bodyText).toContain("Scope: Structural steel framing for levels 1-9");
  expect(draft.bodyText).toContain("Required on site: Project week 48");
  expect(draft.bodyText).toContain("Design status: schematic design");
  expect(draft.bodyText).not.toMatch(/\.pdf|line \d+|<|>/);
  // The seeded operator is a stand-in, not a person a trade could answer, so nothing signs the message.
  expect(draft.bodyText).not.toContain("Thank you,");
  expect(draft.attachments).toEqual(["architect-schematic-design.pdf"]);

  // The same package and contact is never prepared twice.
  const again = await prepareLiveInquiries(ctx, seed.projectId, [{ packageCode: "steel", contactId: "steel-a" }], model);
  expect(again.prepared).toEqual([]);
  expect(again.skipped[0]!.reason).toContain("already prepared");
  const replanned = await loadInquiryPlan(ctx, seed.projectId, { modelReady: true, modelReason: "" });
  expect(replanned.packages.find((pkg) => pkg.code === "steel")!.contacts[0]!.existing)
    .toMatchObject({ id: draft.id, status: "draft" });

  // Approval pins the digest; a wrong digest sends nothing.
  await expect(approveLiveInquiry(ctx, draft.id, "0".repeat(64))).rejects.toThrow("not approvable");
  await approveLiveInquiry(ctx, draft.id, draft.sha256);
  const captured: { raw?: string } = {};
  const sent = await sendLiveInquiry(context(seed, captured), draft.id, directory.map((contact) => contact.address));
  expect(sent).toMatchObject({ providerMessageId: "sent-1", threadId: "thread-1" });
  const raw = Buffer.from(captured.raw!, "base64url").toString();
  expect(raw).toContain("To: pilot+steel-a@example.invalid");
  expect(raw).toContain("Subject: Summit Office Development (SUM-104) - Structural steel framing");
  expect(raw).toContain("Content-Type: multipart/mixed; boundary=\"pier-");
  expect(raw).toContain("Content-Disposition: attachment; filename=\"architect-schematic-design.pdf\"");
  expect(raw).toContain(seed.bytes.toString("base64"));
  expect(raw).toContain("Lead weeks: the number of weeks");
});

it("refuses to send a document that changed after approval", async () => {
  const seed = await seedProject();
  const ctx = context(seed, {});
  // The directory has no contact for cooling; the plan refuses rather than substituting one.
  const prepared = await prepareLiveInquiries(ctx, seed.projectId, [{ packageCode: "cooling", contactId: "steel-a" }], model)
    .catch((error: unknown) => error);
  expect(prepared).toMatchObject({ prepared: [], skipped: [{ packageCode: "cooling",
    reason: "That package and contact are not in this project's plan." }] });

  await prepareLiveInquiries(ctx, seed.projectId, [{ packageCode: "steel", contactId: "steel-a" }], model);
  const { rows: [row] } = await getPool().query<{ id: string; envelope_sha256: string; envelope: { package: unknown } }>(
    "select id, envelope_sha256, envelope from gc_gmail_test_inquiries where project_id = $1", [seed.projectId]);
  // The approved envelope carries the need-by week the plan cites, which is what the baseline prefills from.
  expect(row!.envelope.package).toMatchObject({ code: "steel", needByWeek: 48 });
  await approveLiveInquiry(ctx, row!.id, row!.envelope_sha256);
  // The stored bytes no longer match the digest the operator approved.
  const { rows: [artifact] } = await getPool().query<{ storage_key: string }>(
    "select a.storage_key from artifacts a join gc_project_documents d on d.artifact_id = a.id where d.id = $1",
    [seed.documentId]);
  await writeFile(path.join(seed.root, artifact!.storage_key), Buffer.from("%PDF-1.7 something else entirely"));
  const captured: { raw?: string } = {};
  // The stored bytes fail their own recorded hash before the approved digest is even compared, which is
  // the deeper guard; either refusal stops the send and leaves the approval intact.
  await expect(sendLiveInquiry(context(seed, captured), row!.id, directory.map((contact) => contact.address)))
    .rejects.toThrow(/do not match the recorded hash|changed after approval/);
  expect(captured.raw).toBeUndefined();
  const { rows: [after] } = await getPool().query<{ status: string }>(
    "select status from gc_gmail_test_inquiries where id = $1", [row!.id]);
  expect(after!.status).toBe("approved");
});

it("prepares an unapproved draft again with the current wording and leaves an approved one alone", async () => {
  const seed = await seedProject();
  const ctx = context(seed, {});
  await prepareLiveInquiries(ctx, seed.projectId,
    [{ packageCode: "steel", contactId: "steel-a" }, { packageCode: "steel", contactId: "steel-b" }], model);
  const pool = getPool();
  const read = async () => (await pool.query<{ id: string; contact_id: string; status: string; envelope_sha256: string;
    envelope: { bodyText: string; rfcMessageId: string; returnBy: string; to: string;
      attachments: { contentType: string; filename: string }[] } }>(
    "select id, contact_id, status, envelope_sha256, envelope from gc_gmail_test_inquiries where project_id = $1 order by contact_id",
    [seed.projectId])).rows;
  const [first, second] = await read();
  expect(first!.envelope.attachments[0]!.contentType).toBe("application/pdf");

  // Both rows are put back to what an earlier build wrote: the old wording, and an attachment with no type.
  const was = new Map<string, string>();
  for (const row of [first!, second!]) {
    const old = { ...row.envelope, bodyText: ["Opening written by a model, with a source line.",
      "", "What we have on Structural steel framing:", "Scope per the documents: tower above Level 1",
      "Lead weeks: <number>"].join("\r\n"),
      attachments: row.envelope.attachments.map((item) => ({ ...item, contentType: "application/octet-stream" })) };
    const digest = canonicalHash(old);
    was.set(row.id, digest);
    await pool.query("update gc_gmail_test_inquiries set envelope = $2, envelope_sha256 = $3 where id = $1", [row.id, old, digest]);
  }
  // One of them has been approved before the upgrade; it is the person's decision and stays exactly as it was.
  await approveLiveInquiry(ctx, second!.id, was.get(second!.id)!);

  expect(await refreshDraftInquiries(ctx, seed.projectId)).toBe(1);
  const [after, approved] = await read();
  expect(after!.envelope.bodyText).toContain("Scope: Structural steel framing for levels 1-9");
  expect(after!.envelope.attachments[0]!.contentType).toBe("application/pdf");
  expect(after!.envelope_sha256).toBe(canonicalHash(after!.envelope));
  expect(after!.envelope_sha256).not.toBe(was.get(first!.id));
  // Its recipient, return-by date and message identity are the ones it already had.
  expect([after!.envelope.to, after!.envelope.returnBy, after!.envelope.rfcMessageId])
    .toEqual([first!.envelope.to, first!.envelope.returnBy, first!.envelope.rfcMessageId]);
  expect(approved).toMatchObject({ status: "approved", envelope_sha256: was.get(second!.id) });
  expect(approved!.envelope.bodyText).toContain("Scope per the documents: tower above Level 1");

  // The change is on the audit trail with both digests, and nothing was removed.
  const { rows: audit } = await pool.query<{ metadata: { replacedSha256: string; envelopeSha256: string } }>(
    "select metadata from audit_events where entity_id = $1 and event_type = 'inquiry_draft_prepared_again'", [first!.id]);
  expect(audit).toHaveLength(1);
  expect(audit[0]!.metadata).toEqual({ packageCode: "steel", contactId: "steel-a",
    replacedSha256: was.get(first!.id), envelopeSha256: after!.envelope_sha256 });
  expect((await read())).toHaveLength(2);
  // Preparing again changes nothing once the wording is current.
  expect(await refreshDraftInquiries(ctx, seed.projectId)).toBe(0);

  // The old approved message still goes out with its documents typed by what they are.
  const captured: { raw?: string } = {};
  await sendLiveInquiry(context(seed, captured), second!.id, directory.map((contact) => contact.address));
  const raw = Buffer.from(captured.raw!, "base64url").toString();
  expect(raw).toContain('Content-Type: application/pdf; name="architect-schematic-design.pdf"');
  expect(raw).not.toContain("application/octet-stream");
});

it("signs with the sender's own name and firm, and never with a seeded stand-in", async () => {
  const seed = await seedProject();
  const ctx = context(seed, {});
  expect(await signOffLines(ctx)).toEqual([]);
  const userId = randomUUID();
  await getPool().query("insert into users (id, email, display_name, is_synthetic) values ($1, $2, 'Morgan Ellis', false)",
    [userId, `morgan-${userId}@sender.example`]);
  try {
    const real = { ...ctx, actor: { ...ctx.actor, userId } } as LiveContext;
    expect(await signOffLines(real)).toEqual(["Morgan Ellis", "Northbank Builders"]);
    const prepared = await prepareLiveInquiries(real, seed.projectId, [{ packageCode: "steel", contactId: "steel-a" }], model);
    expect(prepared.prepared[0]!.bodyText.replaceAll("\r\n", "\n")).toMatch(/not an RFQ, order or authorization to proceed\.\n\nThank you,\nMorgan Ellis\nNorthbank Builders$/);
  } finally {
    await getPool().query("delete from users where id = $1", [userId]);
  }
});
