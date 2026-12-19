import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { demoTradeReply } from "../../scripts/gc-trade-reply-demo";
import { getArtifact } from "../../src/server/artifacts/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { deriveProcurementForecast } from "../../src/server/gc-intake/procurement-forecast";
import { appendForecastRevision, createForecastBaseline, getForecastHistory } from "../../src/server/gc-intake/forecast-history";
import type { MailEnvelope } from "../../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { closeFollowup, dispatchFollowupAttempt, getFollowupState, queueFollowupAttempt } from "../../src/server/gc-intake/followup-result";
import { exportForecastRegisterCsv } from "../../src/server/gc-intake/register-export";
import { approveDecisionDraft, authorizeSyntheticFollowupParticipant, createDecisionDraft, getDecisionDraft } from "../../src/server/gc-intake/decision-approval";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { decideIntake, ingestSyntheticFixture } from "../../src/server/gc-intake/service";
import { getInquiryRegister, getTradeReply, ingestSyntheticTradeReply, type SyntheticTradeReply } from "../../src/server/gc-intake/trade-replies";
import { gcFixture, packageSheet } from "../fixtures/gc-intake/mailbox";
import { avery, expectAppError, jordan, PROJECT_A, PROJECT_B, sam, tempStore } from "./helpers";

async function scenario(dispatch = true, projectId = PROJECT_A) {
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
  await decideIntake(avery, review.id, { kind: "link", projectId, proposalSha256: review.proposalSha256, reason: "Fictional source confirmed" });
  const approval = await approveInquiry(avery, review.id, (await getInquiryReview(avery, review.id)).sha256!);
  if (dispatch) expect(await dispatchNextInquiry(avery)).toEqual({ id: approval, status: "provider_accepted" });
  return {
    mailbox, source, intakeId: review.id, approval, store,
    outbox: async () => (await getPool().query("select * from gc_inquiry_outbox where id = $1", [approval])).rows[0],
    fixture: async () => demoTradeReply(await getInquiryReview(avery, review.id)),
    ingest: (input: SyntheticTradeReply) => ingestSyntheticTradeReply(store, avery, mailbox, input),
  };
}

it("pins synthetic follow-up approval to an authorized participant, exact draft and current forecast", async () => {
  const x = await scenario();
  const fixture = await x.fixture();
  await x.ingest(fixture);
  const reply = (await getInquiryRegister(avery, x.intakeId))!.current;
  const assume = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fixture" });
  const base = await createForecastBaseline(avery, PROJECT_A, { inquiryId: x.approval, packageCode: "metal_deck", reason: "Fixture",
    baseline: { timeBasis: { unit: "project_week", origin: "Project start" }, startWeek: assume(16),
      requiredWeek: assume(48), originalLeadWeeks: assume(34), leadTimeBasis: "After verified field dimensions",
      dependency: { kind: "sequential", rationale: "Fixture" } } });
  const forecast = await appendForecastRevision(avery, PROJECT_A, base.id, { replyId: reply.id,
    snapshotSha256: canonicalHash(reply.register_snapshot), priorRevisionId: null, reason: "Accept fixture" });
  const inquiry = await x.outbox();
  await expectAppError(authorizeSyntheticFollowupParticipant(avery, PROJECT_A, x.approval, "0".repeat(64)), "conflict");
  const target = await authorizeSyntheticFollowupParticipant(avery, PROJECT_A, x.approval, inquiry.approval_sha256);
  await expectAppError(authorizeSyntheticFollowupParticipant(avery, PROJECT_A, x.approval, inquiry.approval_sha256), "conflict");
  const input = { forecastRevisionId: forecast.id, priorDraftId: null, participantId: target.id, ownerId: avery.userId,
    selection: "Ask about schedule", objective: "Clarify release trigger", subject: "Fictional follow-up", body: "Please clarify the trigger." };
  await expectAppError(createDecisionDraft(avery, PROJECT_A, base.id, { ...input, participantId: randomUUID() }), "not_found");
  const first = await createDecisionDraft(avery, PROJECT_A, base.id, input);
  expect(first.payload).toMatchObject({ participant: inquiry.envelope.recipient, mode: "synthetic_test_only",
    forecastRevisionId: forecast.id, replySha256: canonicalHash(reply.register_snapshot), ownerId: avery.userId, attachments: [] });
  await expectAppError(approveDecisionDraft(avery, PROJECT_A, base.id, first.id, "0".repeat(64)), "conflict");
  await expectAppError(approveDecisionDraft(jordan, PROJECT_A, base.id, first.id, first.sha256), "not_found");
  const approvals = await Promise.allSettled([
    approveDecisionDraft(avery, PROJECT_A, base.id, first.id, first.sha256),
    approveDecisionDraft(avery, PROJECT_A, base.id, first.id, first.sha256),
  ]);
  expect(approvals.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  expect(approvals.filter((item) => item.status === "rejected")).toHaveLength(1);
  await expectAppError(approveDecisionDraft(avery, PROJECT_A, base.id, first.id, first.sha256), "conflict");
  await closePool();
  expect((await getDecisionDraft(avery, PROJECT_A, base.id, first.id)).status).toBe("approved");
  await expectAppError(createDecisionDraft(avery, PROJECT_A, base.id, { ...input, priorDraftId: first.id }), "conflict");
  const second = await createDecisionDraft(avery, PROJECT_A, base.id, { ...input, priorDraftId: first.id, selection: "Ask about capacity" });
  expect((await getDecisionDraft(avery, PROJECT_A, base.id, first.id)).status).toBe("stale");
  await expectAppError(approveDecisionDraft(avery, PROJECT_A, base.id, first.id, first.sha256), "conflict");
  await approveDecisionDraft(avery, PROJECT_A, base.id, second.id, second.sha256);
  const revised = { ...fixture, providerMessageId: randomUUID(), priorProviderMessageId: fixture.providerMessageId, inReplyTo: null };
  await x.ingest(revised);
  expect((await getDecisionDraft(avery, PROJECT_A, base.id, second.id)).status).toBe("stale");
  await expectAppError(approveDecisionDraft(avery, PROJECT_A, base.id, second.id, second.sha256), "conflict");
  const latest = (await getInquiryRegister(avery, x.intakeId))!.current;
  const nextForecast = await appendForecastRevision(avery, PROJECT_A, base.id, { replyId: latest.id,
    snapshotSha256: canonicalHash(latest.register_snapshot), priorRevisionId: forecast.id, reason: "Accept revised fixture" });
  expect((await getDecisionDraft(avery, PROJECT_A, base.id, second.id)).status).toBe("stale");
  await expectAppError(createDecisionDraft(avery, PROJECT_A, base.id, { ...input, priorDraftId: second.id }), "conflict");
  const third = await createDecisionDraft(avery, PROJECT_A, base.id, { ...input, priorDraftId: second.id, forecastRevisionId: nextForecast.id });
  expect((await getDecisionDraft(avery, PROJECT_A, base.id, third.id)).status).toBe("draft");
  expect(await x.outbox()).toEqual(inquiry);
});

it("accepts exact correlated evidence into immutable forecast history with a stable baseline", async () => {
  const x = await scenario();
  const fixture = await x.fixture();
  const sheet = (weeks: number) => Buffer.from([
    "package_code,lead_weeks,lead_time_basis,certainty,exclusions",
    `steel,${weeks},After release,estimate,`,
    "metal_deck,5,After release,estimate,",
  ].join("\n"));
  const first = { ...fixture, attachments: [{ ...fixture.attachments[0]!, bytes: sheet(34) }] };
  await x.ingest(first);
  const initial = (await getInquiryRegister(avery, x.intakeId))!.current;
  const assume = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fictional plan" });
  const input = { inquiryId: x.approval, packageCode: "steel" as const, reason: "Initial planning basis",
    baseline: { timeBasis: { unit: "project_week" as const, origin: "Project start" },
      startWeek: assume(16), requiredWeek: assume(48), originalLeadWeeks: assume(34),
      dependency: { kind: "sequential" as const, rationale: "Assumed release after gate" }, leadTimeBasis: "After release" } };
  const base = await createForecastBaseline(avery, PROJECT_A, input);
  await expectAppError(createForecastBaseline(avery, PROJECT_A, input), "conflict");
  await expectAppError(createForecastBaseline(avery, PROJECT_B, input), "not_found");
  const firstInput = { replyId: initial.id, snapshotSha256: canonicalHash(initial.register_snapshot),
    priorRevisionId: null, reason: "Accept first cited estimate" };
  await expectAppError(appendForecastRevision(avery, PROJECT_A, base.id, { ...firstInput, snapshotSha256: "0".repeat(64) }), "conflict");
  const a = await appendForecastRevision(avery, PROJECT_A, base.id, firstInput);
  expect(a.result).toMatchObject({ baselineWeek: 50, forecast: { week: 50, classification: "estimate" } });
  await expectAppError(appendForecastRevision(avery, PROJECT_A, base.id, firstInput), "conflict");
  const revised = { ...first, providerMessageId: randomUUID(), priorProviderMessageId: first.providerMessageId,
    inReplyTo: null, attachments: [{ ...first.attachments[0]!, bytes: sheet(40) }] };
  await x.ingest(revised);
  const latest = (await getInquiryRegister(avery, x.intakeId))!.current;
  const next = { replyId: latest.id, snapshotSha256: canonicalHash(latest.register_snapshot),
    priorRevisionId: a.id, reason: "Accept revised lead estimate" };
  await expectAppError(appendForecastRevision(avery, PROJECT_A, base.id, { ...next, priorRevisionId: null }), "conflict");
  await expectAppError(appendForecastRevision(avery, PROJECT_A, base.id, { ...next, replyId: initial.id }), "conflict");
  await expectAppError(appendForecastRevision(sam, PROJECT_B, base.id, next), "not_found");
  const attempts = await Promise.allSettled([
    appendForecastRevision(avery, PROJECT_A, base.id, next), appendForecastRevision(avery, PROJECT_A, base.id, next),
  ]);
  expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(1);
  const b = attempts.find((item) => item.status === "fulfilled")!.value;
  expect(b.result).toMatchObject({ baselineWeek: 50, forecast: { week: 56, weeksBeyondNeed: 8 },
    previous: { forecast: { week: 50 } }, changeFromPreviousWeeks: 6 });
  await expectAppError(appendForecastRevision(avery, PROJECT_A, base.id, next), "conflict");
  const unknown = { ...revised, providerMessageId: randomUUID(), priorProviderMessageId: revised.providerMessageId,
    attachments: [{ ...revised.attachments[0]!, bytes: Buffer.from("package_code,lead_weeks,lead_time_basis,certainty,exclusions\nsteel,,After release,estimate,\nmetal_deck,5,After release,estimate,") }] };
  await x.ingest(unknown);
  const unknownReply = (await getInquiryRegister(avery, x.intakeId))!.current;
  const c = await appendForecastRevision(avery, PROJECT_A, base.id, { replyId: unknownReply.id,
    snapshotSha256: canonicalHash(unknownReply.register_snapshot), priorRevisionId: b.id, reason: "Missing updated lead" });
  expect(c.result).toMatchObject({ forecast: null, unknowns: ["Current lead time is unavailable"] });
  await closePool();
  const history = await getForecastHistory(avery, PROJECT_A, base.id);
  expect(history.baseline.baseline).toEqual(input.baseline);
  expect(history.revisions).toMatchObject([
    { id: a.id, prior_revision_id: null, reply_id: initial.id, reason: firstInput.reason, result: { forecast: { week: 50 } } },
    { id: b.id, prior_revision_id: a.id, reply_id: latest.id, reason: next.reason, result: { forecast: { week: 56 } } },
    { id: c.id, prior_revision_id: b.id, reply_id: unknownReply.id, result: { forecast: null } },
  ]);
  await expect(getPool().query("update gc_forecast_baselines set reason='changed' where id=$1", [base.id])).rejects.toThrow();
  await expect(getPool().query("delete from gc_forecast_revisions where id=$1", [a.id])).rejects.toThrow();
});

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

it("records the follow-up attempt, matched reply, new forecast revision and human closure without duplicate sends", async () => {
  const prepare = async (pkg: "steel" | "metal_deck" = "steel") => {
    const pid = randomUUID();
    await getPool().query("insert into projects (id, org_id, name, job_reference, created_by) values ($1,$2,$3,$4,$5)",
      [pid, avery.orgId, `Follow-up ${pid}`, "FU-1", avery.userId]);
    const sheet = (weeks: number) => Buffer.from(["package_code,lead_weeks,lead_time_basis,certainty,exclusions",
      `steel,${pkg === "steel" ? weeks : 34},After release,estimate,`, `metal_deck,${pkg === "metal_deck" ? weeks : 34},After release,estimate,`].join("\n"));
    const x = await scenario(true, pid);
    const fixture = await x.fixture();
    const first = { ...fixture, attachments: [{ ...fixture.attachments[0]!, bytes: sheet(34) }] };
    await x.ingest(first);
    const reply = (await getInquiryRegister(avery, x.intakeId))!.current;
    const assume = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fixture" });
    const base = await createForecastBaseline(avery, pid, { inquiryId: x.approval, packageCode: pkg, reason: "Fixture",
      baseline: { timeBasis: { unit: "project_week", origin: "Project start" }, startWeek: assume(16), requiredWeek: assume(48),
        originalLeadWeeks: assume(34), leadTimeBasis: "After release", dependency: { kind: "sequential", rationale: "Fixture" } } });
    const forecast = await appendForecastRevision(avery, pid, base.id, { replyId: reply.id,
      snapshotSha256: canonicalHash(reply.register_snapshot), priorRevisionId: null, reason: "Accept fixture" });
    const target = await authorizeSyntheticFollowupParticipant(avery, pid, x.approval, (await x.outbox()).approval_sha256);
    const draft = await createDecisionDraft(avery, pid, base.id, { forecastRevisionId: forecast.id, priorDraftId: null,
      participantId: target.id, ownerId: avery.userId, selection: "Confirm lead", objective: "Confirm the 34-week estimate",
      subject: "Fictional follow-up", body: "Please confirm the lead time." });
    await approveDecisionDraft(avery, pid, base.id, draft.id, draft.sha256);
    const revise = (weeks: number) => x.ingest({ ...first, providerMessageId: randomUUID(), priorProviderMessageId: first.providerMessageId,
      inReplyTo: null, attachments: [{ ...first.attachments[0]!, bytes: sheet(weeks) }] });
    return { x, base, forecast, draft, revise, pid };
  };

  const a = await prepare();
  const queued = await queueFollowupAttempt(avery, a.pid, a.base.id, a.draft.id);
  await expectAppError(queueFollowupAttempt(avery, a.pid, a.base.id, a.draft.id), "conflict");
  await expectAppError(queueFollowupAttempt(jordan, a.pid, a.base.id, a.draft.id), "not_found");
  expect((await getFollowupState(avery, a.pid, queued.id)).state).toBe("not_sent");
  const adapter = new SyntheticMailAdapter<MailEnvelope>();
  const dispatches = await Promise.all([dispatchFollowupAttempt(avery, a.pid, queued.id, adapter), dispatchFollowupAttempt(avery, a.pid, queued.id, adapter)]);
  expect(dispatches.map((item) => item?.status)).toEqual(["provider_accepted", "provider_accepted"]);
  expect(adapter.sends).toHaveLength(1);
  expect(await dispatchFollowupAttempt(avery, a.pid, queued.id)).toEqual({ id: queued.id, status: "provider_accepted" });
  expect((await getFollowupState(avery, a.pid, queued.id)).state).toBe("awaiting_reply");
  const live = await prepare("metal_deck");
  const liveAttempt = await queueFollowupAttempt(avery, live.pid, live.base.id, live.draft.id);
  await getPool().query("update gc_followup_attempts set status='sending', attempt_id=$2, lease_until=clock_timestamp()+interval '1 minute' where id=$1",
    [liveAttempt.id, randomUUID()]);
  const liveAdapter = new SyntheticMailAdapter<MailEnvelope>();
  const waiting = dispatchFollowupAttempt(avery, live.pid, liveAttempt.id, liveAdapter);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await getPool().query("select status from gc_followup_attempts where id=$1", [liveAttempt.id])).rows[0].status).toBe("sending");
  await getPool().query("update gc_followup_attempts set status='provider_accepted', lease_until=null, finished_at=now(), provider_message_id='m1', provider_thread_id='t1' where id=$1", [liveAttempt.id]);
  expect(await waiting).toEqual({ id: liveAttempt.id, status: "provider_accepted" });
  expect(liveAdapter.sends).toHaveLength(0);
  await expectAppError(closeFollowup(avery, a.pid, queued.id, { resolution: "resolved", reason: "No evidence" }), "conflict");
  await a.revise(40);
  expect((await getFollowupState(avery, a.pid, queued.id)).state).toBe("reply_matched_forecast_unreviewed");
  await expectAppError(closeFollowup(avery, a.pid, queued.id, { resolution: "resolved", reason: "Reply not accepted" }), "conflict");
  const latest = (await getInquiryRegister(avery, a.x.intakeId))!.current;
  const revision = await appendForecastRevision(avery, a.pid, a.base.id, { replyId: latest.id,
    snapshotSha256: canonicalHash(latest.register_snapshot), priorRevisionId: a.forecast.id, reason: "Accept 40-week reply" });
  await closePool();
  const ready = await getFollowupState(avery, a.pid, queued.id);
  expect(ready).toMatchObject({ state: "ready_to_close", reply: { id: latest.id }, revision: { id: revision.id } });
  await expectAppError(closeFollowup(sam, PROJECT_B, queued.id, { resolution: "resolved", reason: "Cross tenant" }), "not_found");
  await closeFollowup(avery, a.pid, queued.id, { resolution: "resolved", reason: "Revised lead evidenced" });
  await expectAppError(closeFollowup(avery, a.pid, queued.id, { resolution: "unresolved", reason: "Again" }), "conflict");
  expect(await getFollowupState(avery, a.pid, queued.id)).toMatchObject({ state: "closed",
    closure: { resolution: "resolved", reply_id: latest.id, forecast_revision_id: revision.id, closed_by: avery.userId } });
  const csv = await exportForecastRegisterCsv(avery, a.pid);
  expect(csv.split("\r\n")[0]).toContain("source_artifact_id");
  expect(csv).toContain(`${a.base.id},${a.x.approval}`);
  expect(csv).toContain(",56,conditional,estimate,late,8,6,");
  expect(csv).toContain(latest.id);

  const b = await prepare("metal_deck");
  const stale = await queueFollowupAttempt(avery, b.pid, b.base.id, b.draft.id);
  await expectAppError(closeFollowup(avery, b.pid, stale.id, { resolution: "unresolved", reason: "Closing before send" }), "conflict");
  await b.revise(40);
  expect(await dispatchFollowupAttempt(avery, b.pid, stale.id)).toEqual({ id: stale.id, status: "invalidated" });
  const failed = await getFollowupState(avery, b.pid, stale.id);
  expect(failed.state).toBe("open_send_failed_or_uncertain");
  await closeFollowup(avery, b.pid, stale.id, { resolution: "unresolved", reason: "Approval went stale before sending" });
  expect((await getFollowupState(avery, b.pid, stale.id)).closure).toMatchObject({ resolution: "unresolved", reply_id: null });

  const c = await prepare();
  const racing = await queueFollowupAttempt(avery, c.pid, c.base.id, c.draft.id);
  await getPool().query("update gc_followup_attempts set status='sending', attempt_id=$2, lease_until=clock_timestamp()-interval '1 second' where id=$1",
    [racing.id, randomUUID()]);
  await expectAppError(closeFollowup(avery, c.pid, racing.id, { resolution: "unresolved", reason: "Closing mid-send" }), "conflict");
  const unsent = new SyntheticMailAdapter<MailEnvelope>();
  expect(await dispatchFollowupAttempt(avery, c.pid, racing.id, unsent)).toEqual({ id: racing.id, status: "uncertain" });
  expect(unsent.sends).toHaveLength(0);
  expect((await getPool().query("select 1 from gc_followup_closures where attempt_id=$1", [racing.id])).rowCount).toBe(0);
});
