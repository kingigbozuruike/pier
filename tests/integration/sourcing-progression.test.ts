import { afterAll, beforeAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import type { Mailbox } from "../../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { captureCorrelatedReply, getQuoteView, recordReply, reviewQuote, saveQuoteRevision, submitQuoteForReview } from "../../src/server/quotes/service";
import { configureSourcingMailbox } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { getSourcingRun } from "../../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../../src/server/sourcing/worker";
import type { ObjectStore } from "../../src/server/storage/object-store";
import { day, openSyntheticRecommendationRun } from "../fixtures/sourcing/auto-recommendation";
import { electricalDirectory } from "../fixtures/sourcing/harness";
import { avery, expectAppError, sam, tempStore } from "./helpers";

const mailboxConfig = { address: "automatic@round1a.example", displayName: "Automatic sourcing test", enabled: true };
const base = new Date();
let store: ObjectStore;
let mailbox: Mailbox;

beforeAll(async () => {
  store = await tempStore();
  const directory = electricalDirectory();
  const bundleSupplier = directory.suppliers.find((supplier) => supplier.name === "Metro Electric Supply (synthetic)")!;
  bundleSupplier.preferences = [{ category: "electrical.wire", preference: "preferred", reason: "Multi-lot fixture" }];
  await importSupplierDirectory(avery, directory);
  mailbox = await configureSourcingMailbox(avery, mailboxConfig);
});

afterAll(async () => {
  if (mailbox) await configureSourcingMailbox(avery, { ...mailboxConfig, id: mailbox.id, enabled: false });
  await closePool();
});

it("advances on sufficient evidence for every lot, recovers an expired job lease, and versions a late quote", async () => {
  let adapter = new SyntheticMailAdapter();
  const cycle = (maxJobs?: number) => runSourcingWorkerCycle({ store, adapter, clock: () => base, maxJobs });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-MULTI-LOT", now: base, dueInDays: 6, twoLots: true,
  });
  const view = () => getSourcingRun(avery, run.runId);
  const outbound = () => getPool().query(
    "select id, provider, attempts, provider_receipt from outbound_messages where org_id = $1 and run_id = $2 order by id",
    [avery.orgId, run.runId],
  ).then(({ rows }) => rows);
  const dispatch = await outbound();
  expect(dispatch).toHaveLength(adapter.sends.length);
  expect(dispatch.every((o) => o.provider === "synthetic" && o.attempts === 1 && o.provider_receipt.synthetic)).toBe(true);
  expect(await view()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });

  const bundle = run.sent.find((o) => o.lines.length === 2)!;
  const wire = run.sent.find((o) => o.lines.length === 1 && o.lines[0]?.unit.toLowerCase() === "ft")!;
  const lighting = run.sent.find((o) => o.lines.length === 1 && o.lines[0]?.unit.toLowerCase() === "ea")!;
  const replies = [run.quote(bundle, 10), run.quote(wire, 11), run.quote(lighting, 12)];
  for (const raw of replies.slice(0, 2)) {
    adapter.pushInbound(mailbox, raw);
    expect((await cycle()).failedMailboxIds).toEqual([]);
    expect(await view()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  }
  adapter.pushInbound(mailbox, replies[2]!);
  await cycle(0);
  const { rows: [leased] } = await getPool().query(
    `update workflow_jobs set status = 'running', attempts = 1, locked_by = 'stopped-worker', locked_until = now() - interval '1 second'
      where org_id = $1 and run_id = $2 and kind = 'evaluate_sourcing_run' and status = 'queued' returning id`,
    [avery.orgId, run.runId],
  );
  expect(leased?.id).toBeTruthy();
  await closePool();
  adapter = new SyntheticMailAdapter();
  for (const raw of replies) adapter.pushInbound(mailbox, raw);
  await cycle();
  const first = await view();
  expect(first.status).toBe("recommendation_ready");
  expect(first.recommendations).toHaveLength(1);
  expect(first.recommendations[0]).toMatchObject({
    versionNo: 1, triggerKind: "sufficient_evidence", planStatus: "recommended", minComparableOffersPerLot: 2,
    lotEvidence: [{ comparableOffers: 2 }, { comparableOffers: 2 }],
  });
  expect(first.jobs.filter((j) => j.kind === "evaluate_sourcing_run")).toHaveLength(3);
  expect(first.jobs).toContainEqual({ kind: "evaluate_sourcing_run", status: "succeeded", attempts: 2, lastError: null });
  await cycle();
  expect((await view()).recommendations).toEqual(first.recommendations);

  adapter.pushInbound(mailbox, run.quote(bundle, 8, new Date(base.getTime() + 1000)));
  await cycle();
  await cycle();
  const second = await view();
  expect(second.status).toBe("recommendation_ready");
  expect(second.recommendations).toHaveLength(2);
  expect(second.recommendations[0]).toEqual(first.recommendations[0]);
  expect(second.recommendations[1]).toMatchObject({ versionNo: 2, triggerKind: "late_quote" });
  expect(second.recommendations[1]!.factsVersion).not.toBe(first.recommendations[0]!.factsVersion);
  expect(second.events.filter((event) => event.reason === "sourcing.recommendation_issued").map(({ from, to }) => [from, to]))
    .toEqual([["awaiting_quotes", "recommendation_ready"], ["recommendation_ready", "recommendation_ready"]]);
  expect(await outbound()).toEqual(dispatch);
  expect(adapter.sends).toEqual([]);
  const { rows: audit } = await getPool().query(
    "select event_type, actor_user_id, metadata from audit_events where org_id = $1 and package_id = $2 order by id",
    [avery.orgId, run.packageId],
  );
  expect(audit.filter((e) => e.event_type === "sourcing.recommendation_issued")).toMatchObject([
    { actor_user_id: null, metadata: { versionNo: 1 } }, { actor_user_id: null, metadata: { versionNo: 2 } },
  ]);
  expect(audit.some((e) => /award|purchase.order|negotiat|live.send/.test(e.event_type))).toBe(false);
  await expectAppError(getSourcingRun(sam, run.runId), "not_found");
});

it("issues a provisional result for unresolved scope only after the last response, then versions a late quote", async () => {
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-TERMINAL-SCOPE", now: base,
    dueInDays: 6, unresolvedScope: true,
  });
  expect(run.sent).toHaveLength(4);
  const [first, second, third, fourth] = run.sent;
  const view = () => getSourcingRun(avery, run.runId);
  const approvedSends = adapter.sends;
  const receivedAt = new Date();
  adapter.pushInbound(mailbox, run.quote(first!, 5, receivedAt));
  for (const message of [third!, fourth!]) {
    adapter.pushInbound(mailbox, { ...run.quote(message, 8, receivedAt), bodyText: "No bid.", attachments: [] });
  }
  await cycle();
  expect(await view()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });

  adapter.pushInbound(mailbox, { ...run.quote(second!, 8, receivedAt), envelopeKind: "bounce" });
  await cycle();
  const [v1] = (await view()).recommendations;
  expect(v1).toMatchObject({
    versionNo: 1, triggerKind: "scope_replies_complete", planStatus: "provisional",
    result: { sourcingPlan: { best: null, notices: expect.arrayContaining(["coverage_gap"]) } },
  });
  await cycle();
  expect((await view()).recommendations).toEqual([v1]);

  adapter.pushInbound(mailbox, run.quote(second!, 9, new Date(receivedAt.getTime() + 2_000)));
  await cycle();
  const [retained, v2] = (await view()).recommendations;
  expect(retained).toEqual(v1);
  expect(v2).toMatchObject({ versionNo: 2, triggerKind: "late_quote", result: { sourcingPlan: { best: null } } });
  expect(adapter.sends).toEqual(approvedSends);
});

it("issues a provisional result even if every request bounced before provider acceptance", async () => {
  class BouncingAdapter extends SyntheticMailAdapter {
    override async send() {
      return { status: "bounced" as const, reason: "Synthetic bounce" };
    }
  }
  const adapter = new BouncingAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-ALL-BOUNCED-SCOPE", now: base,
    dueInDays: 6, unresolvedScope: true,
  });
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{ versionNo: 1, triggerKind: "scope_replies_complete", planStatus: "provisional" }],
  });
});

it("does not close unresolved scope early when an approved send is still uncertain", async () => {
  class UncertainAdapter extends SyntheticMailAdapter {
    private first = true;

    override async send(request: Parameters<SyntheticMailAdapter["send"]>[0]) {
      if (!this.first) return super.send(request);
      this.first = false;
      return { status: "uncertain" as const, reason: "Synthetic unknown send result" };
    }
  }
  const adapter = new UncertainAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-UNCERTAIN-SCOPE", now: base,
    dueInDays: 6, unresolvedScope: true,
  });
  for (const message of run.sent.filter((entry) => entry.provider_message_id)) adapter.pushInbound(mailbox, run.quote(message, 5));
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
});

it("closes at the end of the UTC response date and marks overdue RFQs even when mailbox polling fails", async () => {
  let now = base;
  let pollingUnavailable = false;
  const adapter = new class extends SyntheticMailAdapter {
    override async pollInbound(target: Mailbox) {
      if (pollingUnavailable && target.id === mailbox.id) throw new Error("Synthetic provider unavailable");
      return super.pollInbound(target);
    }
  }();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-DEADLINE", now, dueInDays: 2,
  });
  const view = () => getSourcingRun(avery, run.runId);
  pollingUnavailable = true;

  now = new Date(day(base, 2) + "T23:59:59.999Z");
  expect((await cycle()).failedMailboxIds).toContain(mailbox.id);
  expect(await view()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  await cycle();
  const closed = await view();
  expect(closed.status).toBe("recommendation_ready");
  expect(closed.recommendations).toHaveLength(1);
  expect(closed.recommendations[0]).toMatchObject({
    versionNo: 1, triggerKind: "response_deadline", planStatus: "no_complete_plan", lotEvidence: [{ comparableOffers: 0 }],
  });
  expect(closed.jobs.filter((job) => job.kind === "evaluate_sourcing_run")).toHaveLength(1);
  expect(closed.exceptions.filter((exception) => exception.kind === "rfq_overdue")).toHaveLength(run.sent.length);
  const { rows } = await getPool().query(
    "select status from sourcing_rfq_tracking where org_id = $1 and run_id = $2",
    [avery.orgId, run.runId],
  );
  expect(rows.map((r) => r.status)).toEqual(run.sent.map(() => "overdue"));
});

it("marks only genuinely unanswered RFQs overdue when a buyer records replies manually", async () => {
  let now = base;
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-MANUAL-ANSWER-DEADLINE", now, dueInDays: 2,
  });
  const { rows: [declined, offered] } = await getPool().query(
    `select rfq_id, id, accepted_at from outbound_messages where org_id = $1 and run_id = $2
        and id = any($3::uuid[]) order by array_position($3::uuid[], id)`,
    [avery.orgId, run.runId, run.sent.slice(0, 2).map(({ id }) => id)],
  );
  const tracking = async (rfqId: string) => (await getPool().query(
    `select status, latest_reply_id, latest_inbound_id, reply_count from sourcing_rfq_tracking
      where org_id = $1 and run_id = $2 and rfq_id = $3`,
    [avery.orgId, run.runId, rfqId],
  )).rows[0];
  const { replyId: declinedId } = await recordReply(store, avery, declined.rfq_id, {
    status: "declined", repliedAt: new Date(declined.accepted_at.getTime() + 1_000),
  });
  expect(await tracking(declined.rfq_id)).toEqual({
    status: "no_bid", latest_reply_id: declinedId, latest_inbound_id: null, reply_count: 1,
  });
  const offeredAt = new Date(offered.accepted_at.getTime() + 2_000);
  await expectAppError(recordReply(store, avery, offered.rfq_id, {
    status: "received", repliedAt: offeredAt, evidence: { sourceKind: "human_entry" },
  }), "validation");
  expect(await tracking(offered.rfq_id)).toMatchObject({ status: "awaiting_reply", latest_reply_id: null, reply_count: 0 });
  const { replyId, quoteId } = await recordReply(store, avery, offered.rfq_id, {
    status: "received", repliedAt: offeredAt, evidence: { sourceKind: "human_entry", sourceRef: "Supplier phone call" },
  });
  expect(await tracking(offered.rfq_id)).toEqual({
    status: "needs_review", latest_reply_id: replyId, latest_inbound_id: null, reply_count: 1,
  });
  const view = await getQuoteView(avery, quoteId!);
  await saveQuoteRevision(avery, quoteId!, view.lockVersion, {
    currency: "USD", taxBasis: "exclusive", freightStatus: "known", freightAmount: "1",
    taxStatus: "not_applicable", feesStatus: "not_applicable", discountStatus: "not_applicable",
    deliveryLatestDate: day(base, 30), deliveryCommitmentSource: "Supplier phone call",
    lines: view.requested.map((r) => ({
      description: r.description, quantity: r.quantity, unit: r.unit, unitPrice: "10", matchStatus: "matched", rfqLineId: r.id,
    })),
  });
  await submitQuoteForReview(avery, quoteId!, view.lockVersion + 1);
  await reviewQuote(avery, quoteId!, view.lockVersion + 2, { confirmed: true, discrepanciesAcknowledged: true });
  expect(await tracking(offered.rfq_id)).toEqual({
    status: "quote_received", latest_reply_id: replyId, latest_inbound_id: null, reply_count: 1,
  });
  adapter.pushInbound(mailbox, {
    ...run.quote(run.sent[0]!, 5, new Date(declined.accepted_at.getTime() + 500)), envelopeKind: "bounce",
  });
  await cycle();
  expect(await tracking(declined.rfq_id)).toEqual({
    status: "no_bid", latest_reply_id: declinedId, latest_inbound_id: null, reply_count: 1,
  });
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  const after = await getSourcingRun(avery, run.runId);
  expect(after).toMatchObject({
    recommendations: [{ triggerKind: "response_deadline", lotEvidence: [{ comparableOffers: 1 }] }],
  });
  expect(after.exceptions.filter(({ kind }) => kind === "rfq_overdue")).toHaveLength(run.sent.length - 2);
  const { rows: overdue } = await getPool().query(
    "select rfq_id from sourcing_rfq_tracking where org_id = $1 and run_id = $2 and status = 'overdue'",
    [avery.orgId, run.runId],
  );
  expect(overdue).toHaveLength(run.sent.length - 2);
  for (const reply of [declined, offered]) expect(overdue).not.toContainEqual({ rfq_id: reply.rfq_id });
});

it("marks unanswered RFQs overdue after an early recommendation without issuing another version", async () => {
  let now = base;
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-EARLY-THEN-DEADLINE", now, dueInDays: 2,
  });
  const read = () => getSourcingRun(avery, run.runId);
  const unanswered = run.sent.slice(2);
  expect(unanswered.length).toBeGreaterThan(0);
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 10));
  adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 11));
  await cycle();
  const early = await read();
  expect(early).toMatchObject({ status: "recommendation_ready", recommendations: [{ triggerKind: "sufficient_evidence" }] });
  expect(early.exceptions.filter(({ kind }) => kind === "rfq_overdue")).toEqual([]);

  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  await cycle();
  const after = await read();
  expect(after.status).toBe("recommendation_ready");
  expect(after.recommendations).toEqual(early.recommendations);
  const warnings = after.exceptions.filter(({ kind }) => kind === "rfq_overdue");
  expect(warnings).toHaveLength(unanswered.length);
  for (const message of unanswered) {
    expect(warnings).toContainEqual(expect.objectContaining({ message: expect.stringContaining(message.rfq_reference) }));
  }
  const { rows: overdue } = await getPool().query<{ rfq_reference: string }>(
    `select o.rfq_reference from sourcing_rfq_tracking t
      join outbound_messages o on o.org_id = t.org_id and o.run_id = t.run_id and o.rfq_id = t.rfq_id
      where t.org_id = $1 and t.run_id = $2 and t.status = 'overdue'`,
    [avery.orgId, run.runId],
  );
  expect(overdue.map(({ rfq_reference }) => rfq_reference).sort()).toEqual(unanswered.map(({ rfq_reference }) => rfq_reference).sort());
});

it.each([1, 2, 3])("records the unreadable reply in the deadline recommendation on failed attempt %i", async (attempt) => {
  let now = base;
  let blockedBody: string | undefined;
  const adapter = new SyntheticMailAdapter();
  const flakyStore: ObjectStore = {
    kind: store.kind,
    get: store.get.bind(store),
    put: async (key, bytes) => {
      if (bytes.toString() === blockedBody) throw new Error("Synthetic storage failure");
      await store.put(key, bytes);
    },
  };
  const cycle = () => runSourcingWorkerCycle({ store: flakyStore, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store: flakyStore, mailbox, cycle, jobReference: `AUTO-FAILED-REPLY-${attempt}`, now, dueInDays: 2,
  });
  const [failing, answered] = run.sent;
  const failedReply = run.quote(failing!, 5);
  blockedBody = failedReply.bodyText;
  adapter.pushInbound(mailbox, failedReply);
  adapter.pushInbound(mailbox, run.quote(answered!, 10));
  for (let i = 1; i < attempt; i++) await cycle();

  const read = () => getSourcingRun(avery, run.runId);
  const warnings = (view: Awaited<ReturnType<typeof read>>) =>
    view.exceptions.filter((entry) => entry.kind === "inbound_processing_failed");
  const before = await read();
  expect(before).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  expect(warnings(before)).toEqual([]);

  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  const deadline = await read();
  expect(deadline).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{ versionNo: 1, triggerKind: "response_deadline", planStatus: "provisional", lotEvidence: [{ comparableOffers: 1 }] }],
  });
  expect(warnings(deadline)).toMatchObject(attempt === 3 ? [{
    severity: "warning",
    message: `A reply to ${failing!.rfq_reference} could not be processed and will be retried`,
  }] : []);
  expect(deadline.exceptions.filter((entry) => entry.kind === "rfq_overdue")).toHaveLength(run.sent.length - 2);
  const { rows: tracking } = await getPool().query(
    `select o.id, t.rfq_id, t.status, o.rfq_reference, s.name as supplier_name from sourcing_rfq_tracking t
       join outbound_messages o on o.org_id = t.org_id and o.run_id = t.run_id and o.rfq_id = t.rfq_id
       join suppliers s on s.org_id = o.org_id and s.id = o.supplier_id
      where t.org_id = $1 and t.run_id = $2`,
    [avery.orgId, run.runId],
  );
  expect(tracking).toEqual(expect.arrayContaining(run.sent.map(({ id }) => expect.objectContaining({
    id, status: id === failing!.id ? "awaiting_reply" : id === answered!.id ? "quote_received" : "overdue",
  }))));
  const overdue = tracking.filter((row) => row.status === "overdue");
  expect(deadline.exceptions.filter((entry) => entry.kind === "rfq_overdue").map((entry) => entry.message).sort())
    .toEqual(overdue.map((row) => `The response deadline passed for ${row.rfq_reference} (${row.supplier_name}).`).sort());
  const failedRfqId = tracking.find((row) => row.id === failing!.id).rfq_id;
  const stored = async () => (await getPool().query(
    `select input, result from sourcing_run_recommendations where org_id = $1 and run_id = $2 order by version_no`,
    [avery.orgId, run.runId],
  )).rows;
  const [v1] = await stored();
  expect(v1.input.offers).toContainEqual(expect.objectContaining({ rfqId: failedRfqId, replyIngestionPending: true, quote: null }));
  expect(v1.result.offers).toContainEqual(expect.objectContaining({
    rfqId: failedRfqId,
    reasons: ["A reply was received but could not yet be read. Pier will retry processing it, and the recommendation may change."],
  }));
  expect(v1.result.offers).toContainEqual(expect.objectContaining({
    rfqId: overdue[0]!.rfq_id, reasons: ["No reply has been recorded."],
  }));

  for (let i = 0; i < 5; i++) await cycle();
  const stillFailing = await read();
  expect(warnings(stillFailing)).toHaveLength(1);
  expect(stillFailing.recommendations).toEqual(deadline.recommendations);
  expect(await stored()).toEqual([v1]);
  if (attempt < 3) return;

  blockedBody = undefined;
  await cycle();
  const recovered = await read();
  expect(warnings(recovered)).toEqual([]);
  expect(recovered.recommendations).toHaveLength(2);
  expect(recovered.recommendations[0]).toEqual(deadline.recommendations[0]);
  expect(recovered.recommendations[1]).toMatchObject({
    versionNo: 2, triggerKind: "late_quote", lotEvidence: [{ comparableOffers: 2 }],
  });
  expect(recovered.recommendations[1]!.factsVersion).not.toBe(recovered.recommendations[0]!.factsVersion);
  const [preserved, v2] = await stored();
  expect(preserved).toEqual(v1);
  const recoveredOffer = v2.input.offers.find((offer: { rfqId: string }) => offer.rfqId === failedRfqId);
  expect(recoveredOffer).toMatchObject({ replyStatus: "received", quote: expect.objectContaining({ id: expect.any(String) }) });
  expect(recoveredOffer).not.toHaveProperty("replyIngestionPending");
});

it("uses the run's configured evidence minimum instead of the default", async () => {
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-CONFIGURED-MINIMUM", now: base, dueInDays: 8, minimum: 1,
  });
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 9));
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{ versionNo: 1, triggerKind: "sufficient_evidence", minComparableOffersPerLot: 1, lotEvidence: [{ comparableOffers: 1 }] }],
  });
});

it("waits for the deadline when the only offers have incompatible tax bases", async () => {
  let now = base;
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-MIXED-TAX", now, dueInDays: 2,
  });
  const inclusive = run.quote(run.sent[1]!, 11);
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 10));
  adapter.pushInbound(mailbox, { ...inclusive, bodyText: inclusive.bodyText.replace("Tax basis: exclusive", "Tax basis: inclusive") });
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{
      triggerKind: "response_deadline", lotEvidence: [{ comparableOffers: 1 }],
      result: { sourcingPlan: { notices: expect.arrayContaining(["mixed_cost_basis"]) } },
    }],
  });
});

it.each(["declined", "no_bid"])("versions a recommendation after the buyer records a supplier as %s", async (status) => {
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-MANUAL-WITHDRAWAL-" + status, now: base, dueInDays: 6,
  });
  const offeredAt = new Date();
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 5, offeredAt));
  adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 50, offeredAt));
  await cycle();
  const before = await getSourcingRun(avery, run.runId);
  expect(before.recommendations).toHaveLength(1);
  const best = before.recommendations[0]!.result.sourcingPlan!.best!;
  expect(best.landedTotal).toBe("51.00");
  const rfqId = best.offers[0]!.rfqId;
  const { replyId } = await recordReply(store, avery, rfqId, { status, repliedAt: new Date(offeredAt.getTime() + 1_000) });
  const { rows: [tracking] } = await getPool().query(
    `select status, latest_reply_id, latest_inbound_id, reply_count from sourcing_rfq_tracking
      where org_id = $1 and run_id = $2 and rfq_id = $3`,
    [avery.orgId, run.runId, rfqId],
  );
  expect(tracking).toEqual({ status: "no_bid", latest_reply_id: replyId, latest_inbound_id: null, reply_count: 2 });
  await cycle();
  await cycle();
  const after = await getSourcingRun(avery, run.runId);
  expect(after.recommendations).toHaveLength(2);
  expect(after.recommendations[0]).toEqual(before.recommendations[0]);
  expect(after.recommendations[1]).toMatchObject({
    triggerKind: "supplier_withdrawal",
    result: { sourcingPlan: {
      best: { landedTotal: "501.00" },
      offers: expect.arrayContaining([expect.objectContaining({ rfqId, issues: ["withdrawn"] })]),
    } },
  });
});

it("issues a successor when the recommended offers expire with no new mail, keeping the old version", async () => {
  const adapter = new SyntheticMailAdapter();
  let now = base;
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-EXPIRY", now: base, dueInDays: 6,
  });
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 5));
  adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 50));
  await cycle();
  const before = await getSourcingRun(avery, run.runId);
  expect(before.recommendations).toHaveLength(1);
  expect(before.recommendations[0]!.planStatus).toBe("recommended");

  now = new Date(day(base, 21) + "T23:00:00Z");
  await cycle();
  expect((await getSourcingRun(avery, run.runId)).recommendations).toHaveLength(1);

  now = new Date(day(base, 22) + "T00:00:01Z");
  await cycle();
  await cycle();
  const after = await getSourcingRun(avery, run.runId);
  expect(after.recommendations).toHaveLength(2);
  expect(after.recommendations[0]).toEqual(before.recommendations[0]);
  expect(after.recommendations[1]).toMatchObject({
    versionNo: 2, triggerKind: "offer_expired", planStatus: "no_complete_plan",
    result: { sourcingPlan: { best: null, offers: expect.arrayContaining([expect.objectContaining({ issues: ["expired"] })]) } },
  });
  expect(after.status).toBe("recommendation_ready");
});

it("marks a deadline recommendation provisional when the configured minimum is not met", async () => {
  let now = base;
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-DEADLINE-THIN", now, dueInDays: 2, minimum: 3,
  });
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 10));
  adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 11));
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  now = new Date(day(base, 3) + "T00:00:00Z");
  await cycle();
  expect(await getSourcingRun(avery, run.runId)).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{
      versionNo: 1, triggerKind: "response_deadline", planStatus: "provisional", minComparableOffersPerLot: 3,
      lotEvidence: [{ comparableOffers: 2 }],
      result: { sourcingPlan: { status: "provisional", policy: { minOffersPerLine: 3 }, notices: expect.arrayContaining(["thin_evidence"]) } },
    }],
  });
});

it("evaluates manually reviewed retained quotes for both the first recommendation and a later revision", async () => {
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-MANUAL-REVIEW", now: base, dueInDays: 6,
  });
  const read = () => getSourcingRun(avery, run.runId);
  const sender = run.sent[1]!;
  adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 10));
  await cycle();

  const capture = async (price: number, delay: number) => {
    const reply = run.quote(sender, price, new Date(base.getTime() + delay));
    adapter.pushInbound(mailbox, { ...reply, bodyText: "Hello, our quote is attached below." });
    await cycle();
    const { rows: [inbound] } = await getPool().query(
      `select correlated_rfq_id, rfq_reply_id, body_artifact_id from inbound_messages
        where org_id = $1 and correlated_run_id = $2 and provider_message_id = $3`,
      [avery.orgId, run.runId, reply.providerMessageId],
    );
    const { quoteId } = await captureCorrelatedReply(avery, inbound.correlated_rfq_id, inbound.rfq_reply_id, inbound.body_artifact_id);
    const view = await getQuoteView(avery, quoteId);
    await saveQuoteRevision(avery, quoteId, view.lockVersion, {
      currency: "USD", taxBasis: "exclusive", freightStatus: "known", freightAmount: "1",
      taxStatus: "not_applicable", feesStatus: "not_applicable", discountStatus: "not_applicable",
      deliveryLatestDate: day(base, 30), deliveryCommitmentSource: "Retained email body",
      lines: view.requested.map((r) => ({
        description: r.description, quantity: r.quantity, unit: r.unit, unitPrice: String(price), matchStatus: "matched", rfqLineId: r.id,
      })),
    });
    await submitQuoteForReview(avery, quoteId, view.lockVersion + 1);
    return { quoteId, version: view.lockVersion + 2 };
  };

  const review = ({ quoteId, version }: { quoteId: string; version: number }) =>
    reviewQuote(avery, quoteId, version, { confirmed: true, discrepanciesAcknowledged: true });
  const original = await capture(11, 1_000);
  await cycle();
  expect(await read()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  await expectAppError(reviewQuote(avery, original.quoteId, original.version, {
    confirmed: false, discrepanciesAcknowledged: true,
  }), "validation");
  await cycle();
  expect(await read()).toMatchObject({ status: "awaiting_quotes", recommendations: [] });
  await review(original);
  await cycle();
  const first = await read();
  expect(first).toMatchObject({
    status: "recommendation_ready",
    recommendations: [{ versionNo: 1, triggerKind: "sufficient_evidence", planStatus: "recommended", lotEvidence: [{ comparableOffers: 2 }] }],
  });

  const revised = await capture(8, 2_000);
  expect((await read()).recommendations).toEqual(first.recommendations);
  await review(revised);
  await cycle();
  await cycle();
  const second = await read();
  expect(second.recommendations).toHaveLength(2);
  expect(second.recommendations[0]).toEqual(first.recommendations[0]);
  expect(second.recommendations[1]).toMatchObject({
    versionNo: 2, triggerKind: "late_quote",
    result: { sourcingPlan: { best: { offers: [{ quoteRevisionId: revised.quoteId }] } } },
  });
});

it("reissues a recommendation when its selected supplier withdraws and does not reissue on replay", async () => {
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
  const run = await openSyntheticRecommendationRun({
    actor: avery, store, mailbox, cycle, jobReference: "AUTO-WITHDRAWAL", now: base, dueInDays: 6,
  });
  const [cheap, other] = run.sent;
  const offeredAt = new Date(base.getTime() + 1_000);
  adapter.pushInbound(mailbox, run.quote(cheap!, 5, offeredAt));
  adapter.pushInbound(mailbox, run.quote(other!, 50, offeredAt));
  await cycle();
  const read = () => getSourcingRun(avery, run.runId);
  const first = await read();
  expect(first.recommendations[0]?.result.sourcingPlan?.best?.landedTotal).toBe("51.00");
  const withdrawnRfq = first.recommendations[0]!.result.sourcingPlan!.best!.offers[0]!.rfqId;

  const noBid = { ...run.quote(cheap!, 5, base), providerMessageId: "earlier-no-bid-" + run.runId, bodyText: "We cannot quote this one." };
  adapter.pushInbound(mailbox, noBid);
  await cycle();
  expect((await read()).recommendations).toEqual(first.recommendations);
  const withdrawal = { ...noBid, providerMessageId: "later-no-bid-" + run.runId, receivedAt: new Date(base.getTime() + 2_000) };
  adapter.pushInbound(mailbox, withdrawal);
  await cycle();
  adapter.pushInbound(mailbox, withdrawal);
  await cycle();
  const updated = await read();
  expect(updated.status).toBe("recommendation_ready");
  expect(updated.recommendations).toHaveLength(2);
  expect(updated.recommendations[0]).toEqual(first.recommendations[0]);
  expect(updated.recommendations[1]).toMatchObject({
    versionNo: 2, triggerKind: "supplier_withdrawal", planStatus: "provisional", lotEvidence: [{ comparableOffers: 1 }],
    result: { sourcingPlan: {
      best: { landedTotal: "501.00" },
      offers: expect.arrayContaining([expect.objectContaining({ rfqId: withdrawnRfq, issues: ["withdrawn"] })]),
    } },
  });
});
