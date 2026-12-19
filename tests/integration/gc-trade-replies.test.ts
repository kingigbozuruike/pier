import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { demoTradeReply } from "../../scripts/gc-trade-reply-demo";
import { getArtifact } from "../../src/server/artifacts/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { deriveProcurementForecast } from "../../src/server/gc-intake/procurement-forecast";
import { decideIntake, ingestSyntheticFixture } from "../../src/server/gc-intake/service";
import { getInquiryRegister, getTradeReply, ingestSyntheticTradeReply, type SyntheticTradeReply } from "../../src/server/gc-intake/trade-replies";
import { gcFixture, packageSheet } from "../fixtures/gc-intake/mailbox";
import { avery, expectAppError, jordan, PROJECT_A, sam, tempStore } from "./helpers";

async function scenario(dispatch = true) {
  const mailbox = randomUUID();
  await getPool().query(
    `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
     values ($1,$2,'synthetic',$3,'Reply test',true,$4)`,
    [mailbox, avery.orgId, `${mailbox}@reply.example.invalid`, avery.userId],
  );
  const store = await tempStore();
  const source = gcFixture(randomUUID());
  source.packageSheet.bytes = packageSheet("Riverside Medical Office Building", "NB-2611");
  const { review } = await ingestSyntheticFixture(store, avery, mailbox, source);
  await decideIntake(avery, review.id, { kind: "link", projectId: PROJECT_A, proposalSha256: review.proposalSha256, reason: "Fictional source confirmed" });
  const approval = await approveInquiry(avery, review.id, (await getInquiryReview(avery, review.id)).sha256!);
  if (dispatch) expect(await dispatchNextInquiry(avery)).toEqual({ id: approval, status: "provider_accepted" });
  return {
    mailbox, source, intakeId: review.id, approval, store,
    outbox: async () => (await getPool().query("select * from gc_inquiry_outbox where id = $1", [approval])).rows[0],
    fixture: async () => demoTradeReply(await getInquiryReview(avery, review.id)),
    ingest: (input: SyntheticTradeReply) => ingestSyntheticTradeReply(store, avery, mailbox, input),
  };
}

it("matches the exact receipt, retains every original, and replays without duplicate facts after restart", async () => {
  const x = await scenario();
  const before = await x.outbox();
  const fixture = await x.fixture();
  const duplicates = await Promise.all([x.ingest(fixture), x.ingest(fixture)]);
  expect(duplicates.filter((item) => item.created)).toHaveLength(1);
  const id = duplicates[0]!.id;
  expect(duplicates.every((item) => item.id === id && item.quarantineReason === null)).toBe(true);
  await closePool();
  expect(await x.ingest(fixture)).toEqual({ id, created: false, quarantineReason: null });
  await expectAppError(x.ingest({ ...fixture, email: { ...fixture.email, bytes: Buffer.from("changed original") } }), "conflict");
  const detail = await getTradeReply(avery, id);
  expect(detail.sources).toHaveLength(3);
  for (const source of detail.sources) {
    const expected = [fixture.email, ...fixture.attachments].find((item) => item.providerSourceId === source.providerSourceId)!;
    const stored = await getArtifact(x.store, avery, source.artifactId);
    expect(stored.meta.projectId).toBeNull();
    expect(stored.bytes).toEqual(expected.bytes);
    expect(source.sha256).toBe(createHash("sha256").update(expected.bytes).digest("hex"));
  }
  const register = await getInquiryRegister(avery, x.intakeId);
  expect(register?.history).toEqual([]);
  expect(register?.current).toMatchObject({ id, inquiry_id: x.approval, register_snapshot: {
    parser: "synthetic-trade-sheet-v1", packages: [
      { code: "steel", leadWeeks: { state: "found", value: 12, source: { providerSourceId: "trade-sheet", location: "Row 2, lead_weeks" } },
        basis: { value: "After approved submittals" }, certainty: { value: "estimate" }, exclusions: { value: "Installation excluded" } },
      { code: "metal_deck", leadWeeks: { value: 5 }, basis: { value: "After verified field dimensions" },
        certainty: { value: "commitment" }, exclusions: { state: "missing" } },
    ],
  } });
  const fact = register!.current.register_snapshot!.packages[0]!;
  const assume = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fixture plan" });
  const forecast = deriveProcurementForecast({ current: fact, baseline: {
    timeBasis: { unit: "project_week", origin: "Fixture project start" },
    startWeek: assume(16), requiredWeek: assume(48), originalLeadWeeks: assume(34),
    leadTimeBasis: "After approved submittals", dependency: { kind: "sequential", rationale: "Fixture assumption" },
  } });
  expect(forecast).toMatchObject({ baselineWeek: 50, forecast: { week: 28, classification: "estimate" },
    evidence: { leadWeeks: { source: { providerSourceId: "trade-sheet", location: "Row 2, lead_weeks" } } } });
  expect(await x.outbox()).toEqual(before);
  const events = await getPool().query(`select event_type from audit_events where org_id = $1 and entity_id = $2 and entity_type = 'gc_trade_reply'`,
    [avery.orgId, id]);
  expect(events.rows).toEqual([{ event_type: "gc_trade_reply.matched" }]);
});

it("quarantines sender, recipient, thread and reference mismatches without attaching evidence or changing the approval", async () => {
  const x = await scenario();
  const before = await x.outbox();
  const fixture = await x.fixture();
  const cases = [
    ["sender_mismatch", { senderAddress: "other@example.invalid" }],
    ["recipient_mismatch", { recipientAddress: "other@example.invalid" }],
    ["thread_mismatch", { providerThreadId: "different-thread" }],
    ["reference_mismatch", { inReplyTo: "different-message" }],
    ["reference_mismatch", { inquiryReference: randomUUID() }],
    ["reference_mismatch", { inReplyTo: null, inquiryReference: null }],
  ] as const;
  for (const [reason, fields] of cases) {
    const result = await x.ingest({ ...fixture, ...fields, providerMessageId: randomUUID() });
    expect(result.quarantineReason).toBe(reason);
    const found = await getTradeReply(avery, result.id);
    expect(found.reply).toMatchObject({ inquiry_id: null, intake_id: null, register_snapshot: null });
    expect(found.sources).toHaveLength(3);
    const { rows } = await getPool().query(
      `select project_id from audit_events where org_id = $1 and entity_id = $2 and event_type = 'gc_trade_reply.quarantined'`,
      [avery.orgId, result.id],
    );
    expect(rows).toEqual([{ project_id: null }]);
  }
  const otherMailbox = randomUUID();
  await getPool().query(
    `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
     values ($1,$2,'synthetic',$3,'Different mailbox',true,$4)`,
    [otherMailbox, avery.orgId, `${otherMailbox}@reply.example.invalid`, avery.userId],
  );
  expect((await ingestSyntheticTradeReply(x.store, avery, otherMailbox, fixture)).quarantineReason).toBe("thread_mismatch");
  expect(await getInquiryRegister(avery, x.intakeId)).toBeNull();
  expect(await x.outbox()).toEqual(before);
  expect((await x.ingest(fixture)).quarantineReason).toBeNull();
});

it("cannot attach a reply to an inquiry before an eligible simulator receipt exists", async () => {
  const accepted = await scenario();
  const x = await scenario(false);
  const fixture = await accepted.fixture();
  const result = await x.ingest({ ...fixture, inquiryReference: x.approval });
  expect(result.quarantineReason).toBe("thread_mismatch");
  expect(await getInquiryRegister(avery, x.intakeId)).toBeNull();
  expect((await x.outbox()).status).toBe("queued");
  expect(await dispatchNextInquiry(avery)).toEqual({ id: x.approval, status: "provider_accepted" });
  expect((await x.ingest({ ...fixture, inquiryReference: x.approval })).created).toBe(false);
  expect(await getInquiryRegister(avery, x.intakeId)).toBeNull();
});

it("keeps previous snapshots and evidence while exposing contradictory and malformed values as unresolved", async () => {
  const x = await scenario();
  const fixture = await x.fixture();
  const first = await x.ingest(fixture);
  const sheet = [
    "package_code,lead_weeks,lead_time_basis,certainty,exclusions",
    "steel,10,After approval,estimate,",
    "steel,12,After release,commitment,Installation excluded",
    "metal_deck,0,,guess,",
  ].join("\n");
  const revision: SyntheticTradeReply = { ...fixture, providerMessageId: randomUUID(), priorProviderMessageId: fixture.providerMessageId,
    attachments: [{ ...fixture.attachments[0]!, bytes: Buffer.from(sheet) }], inReplyTo: null };
  const second = await x.ingest(revision);
  expect(second.quarantineReason).toBeNull();
  const revised = await getInquiryRegister(avery, x.intakeId);
  expect(revised?.current).toMatchObject({ id: second.id, prior_reply_id: first.id, register_snapshot: { packages: [
    { code: "steel", leadWeeks: { state: "conflicting", alternatives: [
      { value: 10, source: { location: "Row 2, lead_weeks" } }, { value: 12, source: { location: "Row 3, lead_weeks" } },
    ] }, basis: { state: "conflicting" }, certainty: { state: "conflicting" } },
    { code: "metal_deck", leadWeeks: { state: "unreadable" }, basis: { state: "missing" },
      certainty: { state: "unreadable" }, exclusions: { state: "missing" } },
  ] } });
  expect(revised?.history).toMatchObject([{ id: first.id, register_snapshot: { packages: [{ leadWeeks: { value: 12 } }, { leadWeeks: { value: 5 } }] } }]);
  expect((await x.ingest({ ...revision, providerMessageId: randomUUID() })).quarantineReason).toBe("revision_mismatch");
  const unreadable = await x.ingest({ ...revision, providerMessageId: randomUUID(), priorProviderMessageId: revision.providerMessageId,
    attachments: [{ ...revision.attachments[0]!, bytes: Buffer.from([0xfe, 0x00]) }] });
  expect(unreadable.quarantineReason).toBeNull();
  expect((await getInquiryRegister(avery, x.intakeId))?.current.register_snapshot?.packages[0]?.leadWeeks.state).toBe("unreadable");
});

it("retains earlier evidence as historical and quarantines a late old-source reply without exposing it across tenants", async () => {
  const x = await scenario();
  const fixture = await x.fixture();
  const first = await x.ingest(fixture);
  const newer = gcFixture(randomUUID(), { priorProviderEnvelopeId: x.source.providerEnvelopeId, providerThreadId: x.source.providerThreadId });
  newer.packageSheet.bytes = Buffer.from(x.source.packageSheet.bytes.toString().replace(",48,", ",53,"));
  const { review } = await ingestSyntheticFixture(x.store, avery, x.mailbox, newer);
  await decideIntake(avery, review.id, { kind: "link", projectId: PROJECT_A, proposalSha256: review.proposalSha256, reason: "New fictional project source confirmed" });
  const late = await x.ingest({ ...fixture, providerMessageId: randomUUID(), priorProviderMessageId: fixture.providerMessageId });
  expect(late.quarantineReason).toBe("source_superseded");
  expect(await getInquiryRegister(avery, review.id)).toBeNull();
  expect(await getInquiryRegister(avery, x.intakeId)).toMatchObject({ historicalSource: true, current: { id: first.id }, history: [] });
  const evidence = await getTradeReply(avery, late.id);
  for (const actor of [sam, jordan]) {
    await expectAppError(getTradeReply(actor, first.id), "not_found");
    await expectAppError(getTradeReply(actor, late.id), "not_found");
    await expectAppError(getInquiryRegister(actor, x.intakeId), "not_found");
    await expectAppError(getArtifact(x.store, actor, evidence.sources[0]!.artifactId), "not_found");
    await expectAppError(ingestSyntheticTradeReply(x.store, actor, x.mailbox, fixture), "not_found");
  }
});
