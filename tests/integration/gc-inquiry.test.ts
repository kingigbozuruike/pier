import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { decideIntake, ingestSyntheticFixture, type IntakeReview } from "../../src/server/gc-intake/service";
import type { MailEnvelope } from "../../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { gcFixture, packageSheet } from "../fixtures/gc-intake/mailbox";
import { avery, jordan, sam, expectAppError, PROJECT_A, tempStore } from "./helpers";

async function scenario(options: { sheet?: Buffer } = {}) {
  const mailbox = randomUUID();
  await getPool().query(
    `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
     values ($1, $2, 'synthetic', $3, 'Inquiry test', true, $4)`,
    [mailbox, avery.orgId, `${mailbox}@gc.example.invalid`, avery.userId],
  );
  const store = await tempStore();
  const sheet = options.sheet ?? packageSheet("Riverside Medical Office Building", "NB-2611");
  const first = gcFixture(randomUUID());
  first.packageSheet.bytes = sheet;
  const { review } = await ingestSyntheticFixture(store, avery, mailbox, first);
  async function link(item: IntakeReview) {
    await decideIntake(avery, item.id, { kind: "link", projectId: PROJECT_A, reason: "Verified test project", proposalSha256: item.proposalSha256 });
  }
  async function successor() {
    const next = gcFixture(randomUUID(), { providerThreadId: first.providerThreadId, priorProviderEnvelopeId: first.providerEnvelopeId });
    next.packageSheet.bytes = Buffer.from(sheet.toString().replace(",48,", ",52,"));
    return (await ingestSyntheticFixture(store, avery, mailbox, next)).review;
  }
  return { id: review.id, mailbox, review, link, successor };
}

const adapterFor = () => new SyntheticMailAdapter<MailEnvelope>();

it("requires a project decision and exact approval, queues one attempt and persists a synthetic receipt after restart", async () => {
  const x = await scenario();
  const adapter = adapterFor();
  expect(await dispatchNextInquiry(avery, adapter)).toBeNull();
  expect((await getInquiryReview(avery, x.id)).status).toBe("blocked");
  await expectAppError(approveInquiry(avery, x.id, "0".repeat(64)), "conflict");
  await x.link(x.review);
  const draft = await getInquiryReview(avery, x.id);
  expect(draft.status).toBe("draft");
  expect(draft.envelope).toMatchObject({ projectId: PROJECT_A, attachments: [],
    recipient: { email: "estimating@steel-trade.example.invalid" }, source: { intakeId: x.id, proposalSha256: x.review.proposalSha256 },
    scope: [
      { code: "steel", needByWeek: { state: "found", certainty: "estimate", source: { providerSourceId: "attachment-sheet" } } },
      { code: "metal_deck", scope: { state: "missing" }, dependsOn: { state: "found", value: "steel" } },
    ],
  });
  const envelope = draft.envelope!;
  const altered = [
    { ...envelope, recipient: { ...envelope.recipient, email: "other@example.invalid" } },
    { ...envelope, bodyText: envelope.bodyText + " Altered." },
    { ...envelope, attachments: [{ artifactId: x.review.sources[0]!.artifactId }] },
    { ...envelope, scope: envelope.scope.slice(0, 1) },
    { ...envelope, source: { ...envelope.source, proposalSha256: "0".repeat(64) } },
  ];
  for (const edit of altered) await expectAppError(approveInquiry(avery, x.id, canonicalHash(edit)), "conflict");
  expect(await dispatchNextInquiry(avery, adapter)).toBeNull();
  const [a, b] = await Promise.all([approveInquiry(avery, x.id, draft.sha256!), approveInquiry(avery, x.id, draft.sha256!)]);
  expect(a).toBe(b);
  expect((await getInquiryReview(avery, x.id)).status).toBe("queued");
  await expect(getPool().query(`update gc_inquiry_outbox set envelope = '{}' where id = $1`, [a])).rejects.toThrow(/immutable/);
  expect(adapter.sends).toEqual([]);
  await closePool();
  const results = await Promise.all([dispatchNextInquiry(avery, adapter), dispatchNextInquiry(avery, adapter)]);
  expect(results).toContainEqual({ id: a, status: "provider_accepted" });
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(adapter.sends).toMatchObject([{ recipientEmail: envelope.recipient.email, subject: envelope.subject,
    bodyText: envelope.bodyText, idempotencyKey: `gc-inquiry:${a}` }]);
  await closePool();
  const restarted = adapterFor();
  expect(await dispatchNextInquiry(avery, restarted)).toBeNull();
  expect(restarted.sends).toEqual([]);
  expect(await approveInquiry(avery, x.id, draft.sha256!)).toBe(a);
  expect(await getInquiryReview(avery, x.id)).toMatchObject({
    status: "provider_accepted", approvedBy: avery.displayName, messageId: expect.stringMatching(/^synthetic-message-/),
  });
  const audit = await getPool().query("select event_type from audit_events where org_id = $1 and entity_id = $2 order by id", [avery.orgId, a]);
  expect(audit.rows.map((row) => row.event_type)).toEqual(["gc_inquiry.approved", "gc_inquiry.provider_accepted"]);
});

it("invalidates an unsent approval when a newer linked source or mailbox revocation changes the authority", async () => {
  const x = await scenario();
  await x.link(x.review);
  const before = await getInquiryReview(avery, x.id);
  const approved = await approveInquiry(avery, x.id, before.sha256!);
  const next = await x.successor();
  expect((await getInquiryReview(avery, next.id)).status).toBe("blocked");
  const adapter = adapterFor();
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: approved, status: "invalidated" });
  expect((await getInquiryReview(avery, x.id)).reason).toMatch(/newer source/i);
  await x.link(next);
  const after = await getInquiryReview(avery, next.id);
  expect(after.sha256).not.toBe(before.sha256);
  await expectAppError(approveInquiry(avery, next.id, before.sha256!), "conflict");
  const replacement = await approveInquiry(avery, next.id, after.sha256!);
  await getPool().query("update sourcing_mailboxes set enabled = false where id = $1", [x.mailbox]);
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: replacement, status: "invalidated" });
  expect(adapter.sends).toEqual([]);
});

it("preserves a definitive failure separately from uncertainty and blocks another attempt after uncertainty", async () => {
  const failed = await scenario();
  await failed.link(failed.review);
  const first = await approveInquiry(avery, failed.id, (await getInquiryReview(avery, failed.id)).sha256!);
  const adapter = new SyntheticMailAdapter<MailEnvelope>({ byMessage: { [`gc-inquiry:${first}`]: "failed" } });
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: first, status: "failed" });
  expect((await getInquiryReview(avery, failed.id)).reason).toMatch(/failed/);
  const x = await scenario();
  await x.link(x.review);
  const approved = await approveInquiry(avery, x.id, (await getInquiryReview(avery, x.id)).sha256!);
  class MissingReceipt extends SyntheticMailAdapter<MailEnvelope> {
    override async send(request: MailEnvelope): Promise<never> {
      await super.send(request);
      throw new Error("Simulation lost the response");
    }
  }
  const noReceipt = new MissingReceipt();
  expect(await dispatchNextInquiry(avery, noReceipt)).toEqual({ id: approved, status: "uncertain" });
  expect(noReceipt.sends).toHaveLength(1);
  await closePool();
  expect(await dispatchNextInquiry(avery, adapter)).toBeNull();
  const next = await x.successor();
  await x.link(next);
  expect(await getInquiryReview(avery, next.id)).toMatchObject({ status: "blocked", reason: expect.stringMatching(/Do not resend/) });
  await expectAppError(approveInquiry(avery, next.id, "0".repeat(64)), "conflict");
});

it("does not dispatch when the approving operator is no longer authorized", async () => {
  const x = await scenario();
  await x.link(x.review);
  const admin = { ...jordan, role: "admin" as const };
  await getPool().query("update memberships set role = 'admin' where org_id = $1 and user_id = $2", [jordan.orgId, jordan.userId]);
  let approved: string;
  try {
    approved = await approveInquiry(admin, x.id, (await getInquiryReview(admin, x.id)).sha256!);
  } finally {
    await getPool().query("update memberships set role = 'buyer' where org_id = $1 and user_id = $2", [jordan.orgId, jordan.userId]);
  }
  const adapter = adapterFor();
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: approved, status: "invalidated" });
  expect(adapter.sends).toEqual([]);
});

it("recovers an expired sending checkpoint without touching the adapter, and fences other tenants and buyers", async () => {
  const x = await scenario();
  await x.link(x.review);
  const draft = await getInquiryReview(avery, x.id);
  for (const actor of [sam, jordan]) {
    await expectAppError(getInquiryReview(actor, x.id), "not_found");
    await expectAppError(approveInquiry(actor, x.id, draft.sha256!), "not_found");
  }
  const approved = await approveInquiry(avery, x.id, draft.sha256!);
  expect(await dispatchNextInquiry(sam, adapterFor())).toBeNull();
  await expectAppError(dispatchNextInquiry(jordan, adapterFor()), "not_found");
  await getPool().query(
    `update gc_inquiry_outbox set status = 'sending', attempt_id = $2, lease_until = clock_timestamp() - interval '1 second'
      where org_id = $1 and id = $3`, [avery.orgId, randomUUID(), approved],
  );
  await closePool();
  const adapter = adapterFor();
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: approved, status: "uncertain" });
  expect(await dispatchNextInquiry(avery, adapter)).toBeNull();
  expect(adapter.sends).toEqual([]);
});

it("carries any package the source names through intake, inquiry and the synthetic dispatch", async () => {
  const x = await scenario({ sheet: Buffer.from([
    "package_code,project_name,job_reference,scope,need_by_week,depends_on",
    "cooling,Riverside Medical Office Building,NB-2611,Chilled water plant,,steel",
    "switchgear,Riverside Medical Office Building,NB-2611,Main switchgear,36,cooling",
    "",
  ].join("\n")) });
  await x.link(x.review);
  const draft = await getInquiryReview(avery, x.id);
  expect(draft.status).toBe("draft");
  expect(draft.envelope!.scope.map((item) => item.code)).toEqual(["cooling", "switchgear"]);
  expect(draft.envelope).toMatchObject({
    subject: "Synthetic availability inquiry: Chilled water plant, Main switchgear",
    returnBy: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    recipient: { email: "estimating@steel-trade.example.invalid" },
  });
  expect(draft.envelope!.bodyText).toContain("Chilled water plant, Main switchgear");
  expect(draft.envelope!.subject).not.toMatch(/[\r\n]/);
  expect(draft.envelope!.bodyText).not.toMatch(/[\r\n]/);
  const approved = await approveInquiry(avery, x.id, draft.sha256!);
  const adapter = adapterFor();
  expect(await dispatchNextInquiry(avery, adapter)).toEqual({ id: approved, status: "provider_accepted" });
  expect(adapter.sends).toMatchObject([{ subject: draft.envelope!.subject, bodyText: draft.envelope!.bodyText }]);
});
