import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Actor } from "../../../src/server/actor";
import { getPool } from "../../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../../src/server/sourcing/directory";
import { startSourcingFromTakeoff } from "../../../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../../../src/server/sourcing/worker";
import type { ObjectStore } from "../../../src/server/storage/object-store";
import { day } from "./auto-recommendation";
import { electricalJob } from "./harness";
import { quoteText } from "./quote-evidence";

/**
 * Four invited suppliers: Alder and Birch reply with quotes, Cedar's request fails at the
 * synthetic provider and Dogwood's outcome is uncertain. Real outbox outcomes, nothing fabricated.
 */
export async function openSendOutcomeScenario(actor: Actor, store: ObjectStore) {
  const tag = randomUUID().slice(0, 8);
  const now = new Date("2099-01-01T12:00:00Z");
  const vendors = ["Alder", "Birch", "Cedar", "Dogwood"].map((name) => ({ name, email: `rfq@${name.toLowerCase()}-${tag}.outcome.example` }));
  const adapter = new SyntheticMailAdapter({ byRecipient: { [vendors[2]!.email]: "failed", [vendors[3]!.email]: "uncertain" } });
  await importSupplierDirectory(actor, {
    categories: [{ code: `ui.outcome.${tag}`, name: "Send outcome wire (synthetic)", terms: [`outcome test wire ${tag}`] }],
    suppliers: vendors.map((v) => ({
      name: `${v.name} outcome ${tag} (synthetic)`, contacts: [{ name: `${v.name} desk`, email: v.email, rfqDefault: true }],
      capabilities: [{ category: `ui.outcome.${tag}` }], servicePostalPrefixes: ["787"],
    })),
  });
  const mailbox = await configureSourcingMailbox(actor, { address: `buyer-${tag}@outcome-fixture.example`, displayName: "Synthetic send-outcome fixture", enabled: true });
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const { runId } = await startSourcingFromTakeoff(store, actor,
    electricalJob({ jobReference: `SEND-OUTCOME-${tag}`, needBy: day(now, 40), responseDue: day(now, 5), minComparableOffersPerLot: 3 }),
    { filename: "synthetic-outcome.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\nO-01,Outcome test wire ${tag},UL 83,10,FT,Synthetic only\n`) });
  await cycle();
  const batch = await prepareApprovalBatch(actor, runId, { mailboxId: mailbox.id });
  assert.equal(batch.items.length, 4);
  await approveBatch(actor, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  await cycle();
  const { rows: sent } = await getPool().query<{
    id: string; status: string; rfq_reference: string; provider_thread_id: string; provider_message_id: string; recipient_email: string; subject: string;
  }>("select * from outbound_messages where org_id = $1 and run_id = $2 order by recipient_email", [actor.orgId, runId]);
  assert.deepEqual(sent.map((m) => m.status), ["provider_accepted", "provider_accepted", "failed", "uncertain"]);
  for (const [i, message] of sent.slice(0, 2).entries()) {
    adapter.pushInbound(mailbox, {
      providerMessageId: `outcome-${message.id}`, providerThreadId: message.provider_thread_id, inReplyTo: message.provider_message_id,
      senderEmail: message.recipient_email, recipientEmail: mailbox.address, subject: `Re: ${message.subject}`, receivedAt: now,
      bodyText: quoteText({ reference: message.rfq_reference, through: day(now, 21), deliveryBy: day(now, 30), price: 5 + i, freight: 1, total: (5 + i) * 10 + 1, lines: [{ quantity: "10", unit: "FT" }] }),
    });
  }
  await cycle();
  return {
    runId, failedRfq: sent[2]!.rfq_reference, uncertainRfq: sent[3]!.rfq_reference,
    async close() { await configureSourcingMailbox(actor, { id: mailbox.id, address: mailbox.address, displayName: mailbox.displayName, enabled: false }); },
  };
}
