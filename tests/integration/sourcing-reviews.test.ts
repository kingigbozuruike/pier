import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { getSourcingRun } from "../../src/server/sourcing/service";
import { recordRunReview } from "../../src/server/sourcing/reviews";
import { getRunWorkspace } from "../../src/server/sourcing/workspace";
import { openSplitRecommendationScenario } from "../fixtures/sourcing/split-recommendation";
import { quoteText } from "../fixtures/sourcing/quote-evidence";
import { day } from "../fixtures/sourcing/auto-recommendation";
import { avery, expectAppError, jordan, sam, tempStore } from "./helpers";

afterAll(closePool);
type Fixture = Awaited<ReturnType<typeof openSplitRecommendationScenario>>;
async function request(f: Fixture) {
  const run = await getSourcingRun(avery, f.runId);
  const recommendation = run.recommendations.at(-1)!;
  const ids = recommendation.result.sourcingPlan!.best!.offers.map((o) => o.rfqId);
  return { kind: "package_override" as const, recommendationId: recommendation.id, requestId: randomUUID(),
    expectedOverrideVersion: 0, reason: "Use the alternate wire supplier for this internal plan", rfqIds: ids, activeMs: "1200" };
}
// Keep RFQ identity resolution tied to the run's pinned inputs, not supplier names supplied by the browser.
const pinned = async (f: Fixture) => (await getRunWorkspace(avery, f.runId)).inputs.at(-1)!.input;

it("accepts an override after a late no-bid from a supplier that never quoted without changing recommendation history", async () => {
  const f = await openSplitRecommendationScenario(avery, await tempStore(), { omitOakReply: true });
  try {
    const original = await getRunWorkspace(avery, f.runId);
    const message = f.sent.find((m) => m.recipient_email === "rfq@oak-split.example")!;
    f.adapter.pushInbound(f.mailbox, { providerMessageId: `late-no-bid-${randomUUID()}`, providerThreadId: message.provider_thread_id,
      inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: f.mailbox.address,
      subject: `Re: ${message.subject}`, receivedAt: f.now, bodyText: "We cannot quote this one." });
    await f.cycle();
    const received = await getRunWorkspace(avery, f.runId);
    expect(received.messages.find((m) => m.recipient_email === message.recipient_email)?.reply_status).toBe("no_bid");
    expect(received.run.recommendations).toEqual(original.run.recommendations);
    const data = await request(f);
    const id = await recordRunReview(avery, f.runId, data);
    const updated = await getRunWorkspace(avery, f.runId);
    expect(updated.reviews).toMatchObject([{ id, recommendation_id: data.recommendationId }]);
    expect(updated.run.recommendations).toEqual(original.run.recommendations);
    expect(updated.reviews[0]!.plan!.offers.map((o) => o.rfqId).sort()).toEqual(data.rfqIds.sort());
    expect(updated.messages).toEqual(received.messages);
    expect(updated.batch).toEqual(original.batch);
    const quoted = f.sent.find((m) => m.recipient_email === "rfq@birch-split.example")!;
    f.adapter.pushInbound(f.mailbox, { providerMessageId: `withdrawal-${randomUUID()}`, providerThreadId: quoted.provider_thread_id,
      inReplyTo: quoted.provider_message_id, senderEmail: quoted.recipient_email, recipientEmail: f.mailbox.address,
      subject: `Re: ${quoted.subject}`, receivedAt: new Date(f.now.getTime() + 1000), bodyText: "We cannot quote this one." });
    await f.cycle(0); // Reject a real withdrawal even before recommendation progression runs.
    await expectAppError(recordRunReview(avery, f.runId, { ...data, expectedOverrideVersion: 1, requestId: randomUUID() }), "conflict");
    expect((await getRunWorkspace(avery, f.runId)).reviews).toEqual(updated.reviews);
  } finally { await f.close(); }
});

it("changes a split package choice with a required reason, keeps v1 intact, records timing and never changes outbound authority", async () => {
  const f = await openSplitRecommendationScenario(avery, await tempStore());
  try {
    const original = await getRunWorkspace(avery, f.runId);
    const input = await pinned(f);
    const rfq = (name: string) => input.offers.find((o) => o.supplierName.startsWith(name))!.rfqId;
    const data = { ...(await request(f)), rfqIds: [rfq("Cedar"), rfq("Maple")] };
    const outbound = async () => (await getPool().query("select * from outbound_messages where run_id = $1 order by id", [f.runId])).rows;
    const authorization = async () => (await getPool().query("select * from sourcing_batch_approvals where run_id = $1 order by id", [f.runId])).rows;
    const beforeSends = await outbound();
    const beforeApproval = await authorization();
    await expectAppError(recordRunReview(avery, f.runId, { ...data, reason: "  " }), "validation");
    await expectAppError(recordRunReview(avery, f.runId, { ...data, rfqIds: [rfq("Cedar")] }), "validation");
    await expectAppError(recordRunReview(avery, f.runId, { ...data, rfqIds: [rfq("Cedar"), rfq("Birch"), rfq("Maple")] }), "validation");
    await expectAppError(recordRunReview(avery, f.runId, { ...data, rfqIds: [randomUUID(), rfq("Maple")] }), "validation");
    for (const actor of [sam, jordan]) await expectAppError(recordRunReview(actor, f.runId, data), "not_found");
    const id = await recordRunReview(avery, f.runId, data);
    expect(await recordRunReview(avery, f.runId, data)).toBe(id);
    await expectAppError(recordRunReview(avery, f.runId, { ...data, reason: "Changed replay payload" }), "conflict");
    const view = await getRunWorkspace(avery, f.runId);
    expect(view.run.recommendations).toEqual(original.run.recommendations);
    expect(view.inputs).toEqual(original.inputs);
    expect(view.reviews).toMatchObject([{ id, kind: "package_override", reason: data.reason, display_name: "Avery Chen", plan: { landedTotal: "102.00", supplierCount: 2 } }]);
    expect(view.reviews[0]!.plan!.offers.map((o) => o.supplierName).sort()).toEqual(["Cedar split wire (synthetic)", "Maple split lighting (synthetic)"]);
    expect(view.reviews[0]!.plan!.offers.every((o) => o.evidence.artifactId && o.assignments.every((a) => a.quoteLine.sourceRef))).toBe(true);
    expect(view.touchpoints).toMatchObject([{ kind: "package_override", active_ms: 1200 }]);
    await expect(getPool().query("update sourcing_run_reviews set reason = 'rewrite' where id = $1", [id])).rejects.toThrow();
    await expectAppError(recordRunReview(avery, f.runId, { ...data, requestId: randomUUID() }), "conflict");
    const revision = { ...data, kind: "revision_request" as const, rfqIds: [], reason: "Please reconsider supplier coverage", requestId: randomUUID(), activeMs: "" };
    for (const actor of [sam, jordan]) await expectAppError(recordRunReview(actor, f.runId, revision), "not_found");
    await expectAppError(recordRunReview(avery, f.runId, { ...revision, reason: "" }), "validation");
    const revisionId = await recordRunReview(avery, f.runId, revision);
    expect(await recordRunReview(avery, f.runId, revision)).toBe(revisionId);
    const requested = await getRunWorkspace(avery, f.runId);
    expect(requested.reviews[1]).toMatchObject({ kind: "revision_request", reason: revision.reason, plan: null, input: null });
    expect(requested.touchpoints[1]).toMatchObject({ kind: "revision_request", active_ms: null });
    await f.cycle();
    expect((await getSourcingRun(avery, f.runId)).recommendations).toEqual(original.run.recommendations);
    expect(await outbound()).toEqual(beforeSends);
    expect(await authorization()).toEqual(beforeApproval);
    expect((await getPool().query("select id from sourcing_runs where package_id = $1", [f.packageId])).rows).toHaveLength(1);
    expect((await getPool().query("select id from audit_events where entity_id = $1", [revisionId])).rows).toHaveLength(1);
  } finally { await f.close(); }
});

it.each([
  { validUntil: "2020-01-01" }, { deliveryBy: "2100-01-01" },
])("cannot override an expired or after-need-by offer: %j", async (cedarQuote) => {
  const f = await openSplitRecommendationScenario(avery, await tempStore(), { cedarQuote });
  try {
    const input = await pinned(f);
    const data = { ...(await request(f)), rfqIds: input.offers.filter((o) => o.supplierName.startsWith("Cedar") || o.supplierName.startsWith("Maple")).map((o) => o.rfqId) };
    await expectAppError(recordRunReview(avery, f.runId, data), "validation");
    expect((await getRunWorkspace(avery, f.runId)).reviews).toEqual([]);
  } finally { await f.close(); }
});

it("rejects concurrent choices and stale quote evidence, retaining old choices without applying them to a later recommendation", async () => {
  const f = await openSplitRecommendationScenario(avery, await tempStore());
  try {
    const data = await request(f);
    const results = await Promise.allSettled([data, { ...data, requestId: randomUUID() }].map((d) => recordRunReview(avery, f.runId, d)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: "conflict" });
    const original = await getRunWorkspace(avery, f.runId);
    const message = f.sent.find((m) => m.recipient_email === "rfq@birch-split.example")!;
    f.adapter.pushInbound(f.mailbox, { providerMessageId: `revised-${randomUUID()}`, providerThreadId: message.provider_thread_id,
      inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: f.mailbox.address,
      subject: `Re: ${message.subject}`, receivedAt: new Date(f.now.getTime() + 1000),
      bodyText: quoteText({ reference: message.rfq_reference, through: day(f.now, 21), deliveryBy: day(f.now, 30), price: 4, freight: 1, total: 41, lines: [{ quantity: "10", unit: message.unit }] }),
    });
    await f.cycle(0); // New facts are accepted, but the autonomous v2 job has not run yet.
    await expectAppError(recordRunReview(avery, f.runId, { ...data, expectedOverrideVersion: 1, requestId: randomUUID() }), "conflict");
    await f.cycle();
    const updated = await getRunWorkspace(avery, f.runId);
    expect(updated.run.recommendations).toHaveLength(2);
    expect(updated.run.recommendations[0]).toEqual(original.run.recommendations[0]);
    expect(updated.reviews).toEqual(original.reviews);
    expect(updated.reviews.filter((r) => r.recommendation_id === updated.run.recommendations[1]!.id)).toEqual([]);
    await expectAppError(recordRunReview(avery, f.runId, { ...data, kind: "revision_request", rfqIds: [], requestId: randomUUID() }), "conflict");
  } finally { await f.close(); }
});
