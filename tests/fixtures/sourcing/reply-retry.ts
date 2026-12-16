import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Actor } from "../../../src/server/actor";
import { SyntheticMailAdapter } from "../../../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../../src/server/sourcing/directory";
import { getSourcingRun, startSourcingFromTakeoff } from "../../../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../../../src/server/sourcing/worker";
import { getPool } from "../../../src/server/db/pool";
import type { ObjectStore } from "../../../src/server/storage/object-store";
import { day } from "./auto-recommendation";
import { electricalJob } from "./harness";
import { quoteText } from "./quote-evidence";

/** Real synthetic ingestion failures and recovery; no exception/status rows are fabricated. */
export async function openReplyRetryScenario(actor: Actor, store: ObjectStore, failedAttempts: 1 | 3 = 3) {
  let now = new Date("2099-01-01T12:00:00Z");
  let failingBody: string | undefined;
  const adapter = new SyntheticMailAdapter();
  const flakyStore: ObjectStore = {
    kind: store.kind, get: store.get.bind(store),
    put: async (key, bytes) => {
      if (bytes.toString() === failingBody) throw new Error("Synthetic reply storage outage");
      await store.put(key, bytes);
    },
  };
  await importSupplierDirectory(actor, {
    categories: [{ code: "ui.retry", name: "Retry wire (synthetic)", terms: ["synthetic retry test wire"] }],
    suppliers: ["Cedar", "Maple", "Oak"].map((name) => ({
      name: `${name} retry fixture (synthetic)`, contacts: [{ name: `${name} desk`, email: `rfq@${name.toLowerCase()}-retry.example`, rfqDefault: true }],
      capabilities: [{ category: "ui.retry" }], servicePostalPrefixes: ["787"],
    })),
  });
  const mailbox = await configureSourcingMailbox(actor, { address: `buyer-${randomUUID()}@retry-fixture.example`, displayName: "Synthetic reply-retry fixture", enabled: true });
  const cycle = () => runSourcingWorkerCycle({ store: flakyStore, adapter, clock: () => now });
  const { runId } = await startSourcingFromTakeoff(flakyStore, actor,
    electricalJob({ jobReference: `REPLY-RETRY-${randomUUID()}`, needBy: day(now, 40), responseDue: day(now, 2) }),
    { filename: "synthetic-retry.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\nR-01,Synthetic retry test wire,UL 83,10,FT,Synthetic only\n") });
  await cycle();
  const batch = await prepareApprovalBatch(actor, runId, { mailboxId: mailbox.id });
  await approveBatch(actor, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  await cycle();
  const { rows: sent } = await getPool().query<{
    id: string; rfq_reference: string; provider_thread_id: string; provider_message_id: string; recipient_email: string; subject: string; supplier_name: string;
  }>(`select o.*, s.name as supplier_name from outbound_messages o join suppliers s on s.org_id = o.org_id and s.id = o.supplier_id
      where o.org_id = $1 and o.run_id = $2 order by o.recipient_email`, [actor.orgId, runId]);
  assert.equal(sent.length, 3);
  const reply = (message: (typeof sent)[number], price: number, revision = 1) => ({
    providerMessageId: `retry-${message.id}-${revision}`, providerThreadId: message.provider_thread_id,
    inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: mailbox.address,
    subject: `Re: ${message.subject}`, receivedAt: now,
    bodyText: quoteText({ reference: message.rfq_reference, through: day(now, 21), deliveryBy: day(now, 30), price, freight: 1, total: price * 10 + 1, lines: [{ quantity: "10", unit: "FT" }] }),
  });
  // Cedar's received reply fails to ingest; Maple replies normally; Oak never replies.
  for (const [index, message] of sent.slice(0, 2).entries()) {
    const price = index ? 10 : 5;
    const raw = reply(message, price);
    if (!index) failingBody = raw.bodyText;
    adapter.pushInbound(mailbox, raw);
  }
  for (let i = 1; i < failedAttempts; i++) await cycle();
  now = new Date(day(now, 3) + "T00:00:00Z");
  await cycle();
  const initial = await getSourcingRun(actor, runId);
  assert.equal(initial.recommendations.length, 1);
  assert.equal(initial.exceptions.filter((e) => e.kind === "inbound_processing_failed").length, failedAttempts === 3 ? 1 : 0);
  assert.equal(initial.exceptions.filter((e) => e.kind === "rfq_overdue").length, 1);
  return {
    runId, failedRfq: sent[0]!.rfq_reference,
    overdueRfq: sent[2]!.rfq_reference, overdueSupplier: sent[2]!.supplier_name,
    async recover() { failingBody = undefined; await cycle(); await cycle(); },
    async lateQuote() { now = new Date(now.getTime() + 1000); adapter.pushInbound(mailbox, reply(sent[2]!, 8)); await cycle(); await cycle(); },
    async reviseQuote() { now = new Date(now.getTime() + 1000); adapter.pushInbound(mailbox, reply(sent[0]!, 4, 2)); await cycle(); await cycle(); },
    async close() { await configureSourcingMailbox(actor, { id: mailbox.id, address: mailbox.address, displayName: mailbox.displayName, enabled: false }); },
  };
}
