import assert from "node:assert/strict";
import type { Actor } from "../src/server/actor";
import { getArtifact } from "../src/server/artifacts/service";
import { getSnapshot, previewComparison, reviewRecommendation } from "../src/server/comparison/service";
import { closePool, getPool } from "../src/server/db/pool";
import { SyntheticMailAdapter } from "../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../src/server/sourcing/approval";
import { importSupplierDirectory } from "../src/server/sourcing/directory";
import { pollSourcingMailbox } from "../src/server/sourcing/ingestion";
import { createDispatchOutboxJob } from "../src/server/sourcing/outbox";
import { getSourcingRun, startSourcingFromTakeoff } from "../src/server/sourcing/service";
import { renderDecisionTrace } from "../src/server/sourcing/trace";
import { getObjectStore } from "../src/server/storage/object-store";
import { drainJobs } from "../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../src/server/workflow/registry";
import { electricalDirectory, electricalJob } from "../tests/fixtures/sourcing/harness";
import { quoteText, textQuotePdf } from "../tests/fixtures/sourcing/quote-evidence";

assert.equal(process.env.PIER_MODE, "local");
const url = new URL(process.env.DATABASE_URL!);
assert.equal(url.host + url.pathname, "127.0.0.1:54329/pier_qa_probe");
const adapter = new SyntheticMailAdapter();
const definitions = { ...JOB_DEFINITIONS, dispatch_outbox: createDispatchOutboxJob(adapter) };
const db = getPool();
const store = getObjectStore();
const say = (step: string, data: unknown) => console.log(step, JSON.stringify(data));
const now = Date.now();
const plusDays = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);
const job = electricalJob({ jobReference: "ROUND1A-COMBINED-01", needBy: plusDays(60), responseDue: plusDays(20) });

try {
  const { rows: [user] } = await db.query(`
    select u.id, u.display_name, m.org_id, m.role, o.name as org_name
      from users u join memberships m on m.user_id=u.id join orgs o on o.id=m.org_id
     where u.is_synthetic and u.email='avery@northbank.example'`);
  assert.ok(user);
  const actor: Actor = { userId: user.id, orgId: user.org_id, role: user.role, displayName: user.display_name, orgName: user.org_name };
  await importSupplierDirectory(actor, electricalDirectory());
  const takeoff = { filename: "two-lots.csv", bytes: Buffer.from(
    "Item,Description,Spec,Qty,UOM,Notes\nW-01,THHN copper building wire,UL 83,10,FT,\nL-01,LED troffer 2x4,4000K,10,EA,\n") };
  const started = await startSourcingFromTakeoff(store, actor, job, takeoff);
  const { runId, packageId } = started;
  say("TAKEOFF", started);
  assert.equal((await getSourcingRun(actor, runId)).status, "planning");
  assert.deepEqual(await drainJobs(definitions), { succeeded: 1, retry: 0, failed: 0, lease_lost: 0 });
  const planned = await getSourcingRun(actor, runId);
  assert.equal(planned.status, "needs_batch_approval");
  console.log(renderDecisionTrace(planned));
  const mailbox = await configureSourcingMailbox(actor, { address: "purchasing@round1a.example", displayName: "QA synthetic only", enabled: true });
  assert.equal(mailbox.provider, "synthetic");
  assert.equal(mailbox.liveSendEnabled, false);
  const batch = await prepareApprovalBatch(actor, runId, { mailboxId: mailbox.id });
  assert.ok(batch.items.every(i => i.contact_email.endsWith(".example")));
  const { rows: [before] } = await db.query("select count(*)::int as n from outbound_messages where run_id=$1", [runId]);
  assert.equal(before.n, 0);
  const approval = await approveBatch(actor, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  say("ONE APPROVAL", { ...approval, batch: batch.batchSha256, recipients: batch.items.map(i => i.contact_email), adapterSendsBeforeWorker: adapter.sends.length });
  assert.equal(adapter.sends.length, 0);
  await drainJobs(definitions);
  const { rows: outbound } = await db.query("select * from outbound_messages where run_id=$1 order by recipient_email", [runId]);
  assert.equal(adapter.sends.length, 5);
  assert.ok(outbound.every(o => o.status === "provider_accepted" && o.attempts === 1));
  assert.equal((await getSourcingRun(actor, runId)).status, "awaiting_quotes");
  say("SYNTHETIC SEND", outbound.map(o => ({ to: o.recipient_email, rfq: o.rfq_reference, id: o.provider_message_id, status: o.status })));

  for (const o of outbound) {
    const broad = o.recipient_email === "rfq@metroelectric.example";
    const { rows: lines } = await db.query("select quantity::text, unit from rfq_lines where rfq_revision_id=$1 order by position", [o.rfq_revision_id]);
    const attachment = { filename: "synthetic-quote.pdf", contentType: "application/pdf", bytes: textQuotePdf(quoteText({
      reference: o.rfq_reference, through: plusDays(30), deliveryBy: plusDays(35),
      price: broad ? 10 : 9, freight: broad ? 10 : 25, total: broad ? 210 : 115, lines,
    })) };
    adapter.pushInbound(mailbox, { providerMessageId: `qa-reply-${o.id}`, providerThreadId: o.provider_thread_id,
      inReplyTo: `<${o.provider_message_id}>`, senderEmail: o.recipient_email, recipientEmail: mailbox.address,
      subject: `Re: ${o.subject}`, bodyText: "Quote attached.", receivedAt: new Date(), attachments: [attachment] });
    const polled = (await pollSourcingMailbox(store, adapter, actor.orgId, mailbox.id)).filter((r) => !r.replay);
    assert.equal(polled.length, 1);
    const [ingested] = polled;
    assert.ok(ingested?.replyId && ingested.correlationStatus === "correlated" && ingested.replyKind === "quote_received");
    const { rows: [evidence] } = await db.query(`
      select q.id as quote_id, q.artifact_id, q.status, q.delivery_latest_date, q.delivery_commitment_source,
             (select count(*)::int from rfq_replies r where r.rfq_id = m.correlated_rfq_id) as reply_count,
             (select count(*)::int from quote_revisions r where r.rfq_id = m.correlated_rfq_id) as quote_count,
             (select count(*)::int from artifacts a where a.org_id = m.org_id and a.project_id = $2 and
                 (a.id = m.body_artifact_id or a.id = q.artifact_id or a.id in (
                   select t.artifact_id from inbound_attachments t where t.inbound_message_id = m.id))) as artifact_count
        from inbound_messages m join quote_revisions q on q.org_id = m.org_id and q.reply_id = m.rfq_reply_id
       where m.id=$1`, [ingested.inboundId, started.projectId]);
    assert.ok(evidence, `No automatic quote for ${o.rfq_reference}`);
    assert.deepEqual([evidence.reply_count, evidence.quote_count, evidence.artifact_count], [1, 1, 1]);
    assert.equal(evidence.status, "reviewed");
    assert.equal(evidence.delivery_latest_date, plusDays(35));
    assert.deepEqual((await getArtifact(store, actor, evidence.artifact_id)).bytes, attachment.bytes);
    say("CORRELATED REPLY → QUOTE", { rfq: o.rfq_reference, ...ingested, ...evidence });
  }

  const { comparison } = await previewComparison(actor, packageId);
  const plan = comparison?.result.sourcingPlan;
  assert.ok(comparison && plan?.best);
  assert.equal(plan.status, "recommended");
  assert.equal(plan.best.landedTotal, "210.00");
  assert.equal(plan.best.supplierCount, 1);
  const winner = plan.best.offers[0]!;
  assert.match(winner.supplierName, /metro/i);
  assert.ok(winner.evidence.artifactId && winner.schedule?.sourceRef && winner.assignments.every((a) => a.quoteLine.sourceRef));
  const split = plan.offers.filter(o => o.decision === "higher_plan_cost");
  assert.equal(split.length, 4);
  assert.ok(split.every(o => o.lowestCompletePlanTotal === "230.00"));
  say("PRODUCT PACKAGE COMPARISON", { status: plan.status, best: plan.best, split, notices: plan.notices });
  const reviewed = await reviewRecommendation(actor, packageId, comparison.inputVersion, {
    decision: "choose", rfqId: winner.rfqId, rationale: "Synthetic QA only: lowest evidenced cost, not an award or order.",
  });
  const snapshot = await getSnapshot(actor, reviewed.snapshotId);
  assert.equal(snapshot.recommendation.selectedRfqId, winner.rfqId);
  assert.deepEqual(snapshot.result.sourcingPlan, plan);
  const { rows: audit } = await db.query("select distinct event_type from audit_events where package_id=$1 order by event_type", [packageId]);
  const { rows: [dispatch] } = await db.query(`select count(*)::int as messages, sum(attempts)::int as attempts,
    count(*) filter (where status='replied')::int as replies from outbound_messages where run_id=$1`, [runId]);
  assert.deepEqual(dispatch, { messages: 5, attempts: 5, replies: 5 });
  assert.ok(!audit.some(e => /award|purchase.order|negotiat|live.send/i.test(e.event_type)));
  say("INTERNAL RECOMMENDATION SNAPSHOT", { ...reviewed, inputSha256: snapshot.inputSha256, selected: winner.rfqId,
    liveSendEnabled: mailbox.liveSendEnabled, provider: mailbox.provider, dispatch });
} finally {
  await closePool();
}
