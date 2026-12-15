import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Actor } from "../src/server/actor";
import { getConfig } from "../src/server/config";
import { closePool, getPool } from "../src/server/db/pool";
import type { Mailbox } from "../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../src/server/mail/synthetic";
import { configureSourcingMailbox } from "../src/server/sourcing/approval";
import { importSupplierDirectory } from "../src/server/sourcing/directory";
import { getSourcingRun } from "../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../src/server/sourcing/worker";
import { getObjectStore } from "../src/server/storage/object-store";
import { day, openSyntheticRecommendationRun } from "../tests/fixtures/sourcing/auto-recommendation";
import { electricalDirectory } from "../tests/fixtures/sourcing/harness";
import { loadLocalEnv } from "./env";

loadLocalEnv();
assert.equal(getConfig().mode, "local", "This demo only runs against a local synthetic environment");
const id = randomUUID().slice(0, 8);
const mailboxConfig = { address: `automatic-demo-${id}@round1a.example`, displayName: "Automatic recommendation demo", enabled: true };
let actor: Actor | undefined;
let configuredMailbox: Mailbox | undefined;
try {
  const { rows } = await getPool().query<Actor>(
    `select u.id as "userId", u.display_name as "displayName", m.org_id as "orgId", m.role, o.name as "orgName"
       from users u join memberships m on m.user_id = u.id join orgs o on o.id = m.org_id
      where u.is_synthetic and lower(u.email) = 'avery@northbank.example'`,
  );
  const owner = rows[0];
  assert.ok(owner, "Synthetic seed not loaded; run npm run db:reset first");
  actor = owner;
  await importSupplierDirectory(actor, electricalDirectory());
  const store = getObjectStore();
  const mailbox = await configureSourcingMailbox(actor, mailboxConfig);
  configuredMailbox = mailbox;
  const start = new Date();
  let now = start;
  let adapter = new SyntheticMailAdapter();
  const cycle = async () => {
    const result = await runSourcingWorkerCycle({ store, adapter, clock: () => now });
    assert.deepEqual(result.failedMailboxIds, []);
    assert.equal(result.jobs.failed + result.jobs.retry + result.jobs.lease_lost, 0);
    return result;
  };
  const common = { actor, store, mailbox, cycle, now: start };
  const evidence = await openSyntheticRecommendationRun({ ...common, jobReference: "AUTO-EVIDENCE-" + id, dueInDays: 7 });
  const read = () => getSourcingRun(owner, evidence.runId);
  const raw1 = evidence.quote(evidence.sent[0]!, 10);
  const raw2 = evidence.quote(evidence.sent[1]!, 11);
  adapter.pushInbound(mailbox, raw1);
  await cycle();
  assert.equal((await read()).status, "awaiting_quotes");
  console.log("1 comparable offer: awaiting_quotes (no recommendation)");
  adapter.pushInbound(mailbox, raw2);
  await cycle();
  const first = await read();
  assert.equal(first.status, "recommendation_ready");
  assert.equal(first.recommendations[0]?.triggerKind, "sufficient_evidence");
  console.log("2 comparable offers: recommendation_ready; v1 sufficient_evidence");

  await closePool();
  adapter = new SyntheticMailAdapter();
  for (const raw of [raw1, raw2]) adapter.pushInbound(mailbox, raw);
  await cycle();
  assert.deepEqual((await read()).recommendations, first.recommendations);
  console.log("Restart and replay: v1 unchanged");
  adapter.pushInbound(mailbox, evidence.quote(evidence.sent[0]!, 8, new Date(start.getTime() + 1000)));
  await cycle();
  const updated = await read();
  assert.deepEqual(updated.recommendations.map((r) => r.triggerKind), ["sufficient_evidence", "late_quote"]);
  assert.deepEqual(updated.recommendations[0], first.recommendations[0]);
  assert.equal(adapter.sends.length, 0);
  console.log("Late revised quote: v2 late_quote, v1 retained; no new outbound send");

  const deadline = await openSyntheticRecommendationRun({ ...common, jobReference: "AUTO-DEADLINE-" + id, dueInDays: 2 });
  const readDeadline = () => getSourcingRun(owner, deadline.runId);
  assert.equal((await readDeadline()).status, "awaiting_quotes");
  now = new Date(day(start, 3) + "T00:00:00Z");
  await cycle();
  const timed = await readDeadline();
  assert.equal(timed.status, "recommendation_ready");
  assert.equal(timed.recommendations[0]?.triggerKind, "response_deadline");
  assert.equal(timed.recommendations[0]?.planStatus, "no_complete_plan");
  assert.equal(timed.exceptions.filter((x) => x.kind === "rfq_overdue").length, deadline.sent.length);
  assert.ok(adapter.sends.every((send) => send.mailbox.provider === "synthetic"));
  console.log(`Deadline passed, no quotes: recommendation_ready; v1 response_deadline, no_complete_plan; ${deadline.sent.length} overdue RFQs`);
  console.log("Internal recommendations only; no award, purchase order, negotiation, or live send.");
} finally {
  try {
    if (actor && configuredMailbox) await configureSourcingMailbox(actor, { ...mailboxConfig, id: configuredMailbox.id, enabled: false });
  } finally {
    await closePool();
  }
}
