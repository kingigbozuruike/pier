import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Actor } from "../../../src/server/actor";
import { getPool } from "../../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../../src/server/sourcing/directory";
import { getSourcingRun, startSourcingFromTakeoff } from "../../../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../../../src/server/sourcing/worker";
import type { ObjectStore } from "../../../src/server/storage/object-store";
import { day } from "./auto-recommendation";
import { electricalJob } from "./harness";
import { quoteText } from "./quote-evidence";

/** Two competing offers per lot; no supplier can cover the whole package. */
export async function openSplitRecommendationScenario(actor: Actor, store: ObjectStore, options: { cedarQuote?: { validUntil?: string; deliveryBy?: string }; omitOakReply?: boolean; mixedTaxBases?: boolean } = {}) {
  let now = new Date("2099-01-01T12:00:00Z");
  const vendors = [
    { name: "Birch split wire (synthetic)", slug: "birch", category: "ui.split.wire", price: 5 },
    { name: "Cedar split wire (synthetic)", slug: "cedar", category: "ui.split.wire", price: 7 },
    { name: "Maple split lighting (synthetic)", slug: "maple", category: "ui.split.lighting", price: 3 },
    { name: "Oak split lighting (synthetic)", slug: "oak", category: "ui.split.lighting", price: 4 },
  ];
  await importSupplierDirectory(actor, {
    categories: [
      { code: "ui.split.wire", name: "Split wire (synthetic)", terms: ["synthetic split copper"] },
      { code: "ui.split.lighting", name: "Split lighting (synthetic)", terms: ["synthetic split luminaire"] },
    ],
    suppliers: vendors.map(({ name, slug, category }) => ({ name,
      contacts: [{ name: `${slug} desk`, email: `rfq@${slug}-split.example`, rfqDefault: true }],
      capabilities: [{ category }], servicePostalPrefixes: ["787"],
    })),
  });
  const mailbox = await configureSourcingMailbox(actor, { address: `buyer-${randomUUID()}@split-fixture.example`, displayName: "Synthetic split fixture", enabled: true });
  const adapter = new SyntheticMailAdapter();
  const cycle = (maxJobs?: number) => runSourcingWorkerCycle({ store, adapter, clock: () => now, maxJobs });
  const { runId, packageId } = await startSourcingFromTakeoff(store, actor,
    electricalJob({ jobReference: `SPLIT-${randomUUID()}`, needBy: day(now, 40), responseDue: day(now, 2) }),
    { filename: "synthetic-split.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\nW-01,Synthetic split copper,UL 83,10,FT,Synthetic only\nL-01,Synthetic split luminaire,4000K,10,EA,Synthetic only\n") });
  await cycle();
  const batch = await prepareApprovalBatch(actor, runId, { mailboxId: mailbox.id });
  await approveBatch(actor, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  await cycle();
  const { rows: sent } = await getPool().query<{
    id: string; rfq_reference: string; recipient_email: string; provider_thread_id: string; provider_message_id: string; subject: string; unit: string;
  }>(`select o.*, (select l.unit from rfq_lines l where l.org_id = o.org_id and l.rfq_revision_id = o.rfq_revision_id order by position limit 1) as unit
      from outbound_messages o where o.org_id = $1 and o.run_id = $2`, [actor.orgId, runId]);
  assert.equal(sent.length, 4);
  for (const message of sent) {
    const vendor = vendors.find(({ slug }) => message.recipient_email === `rfq@${slug}-split.example`)!;
    if (options.omitOakReply && vendor.slug === "oak") continue;
    adapter.pushInbound(mailbox, { providerMessageId: `split-${message.id}`, providerThreadId: message.provider_thread_id,
      inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: mailbox.address,
      subject: `Re: ${message.subject}`, receivedAt: now,
      bodyText: quoteText({ reference: message.rfq_reference, through: vendor.slug === "cedar" ? options.cedarQuote?.validUntil ?? day(now, 21) : day(now, 21), deliveryBy: vendor.slug === "cedar" ? options.cedarQuote?.deliveryBy ?? day(now, 30) : day(now, 30), price: vendor.price,
        freight: 1, total: vendor.price * 10 + 1, lines: [{ quantity: "10", unit: message.unit }] })
        .replace("Tax basis: exclusive", options.mixedTaxBases && ["cedar", "oak"].includes(vendor.slug) ? "Tax basis: inclusive" : "Tax basis: exclusive"),
    });
  }
  await cycle();
  await cycle();
  if (options.cedarQuote || options.omitOakReply || options.mixedTaxBases) { now = new Date(now.getTime() + 3 * 86_400_000); await cycle(); }
  const run = await getSourcingRun(actor, runId);
  if (options.mixedTaxBases) {
    assert.equal(run.recommendations[0]?.result.sourcingPlan?.best, null);
    assert.ok(run.recommendations[0]?.result.sourcingPlan?.notices.includes("mixed_cost_basis"));
  } else assert.equal(run.recommendations[0]?.result.sourcingPlan?.best?.supplierCount, 2);
  return { runId, packageId, adapter, mailbox, cycle, sent, now, async close() { await configureSourcingMailbox(actor, { id: mailbox.id, address: mailbox.address, displayName: mailbox.displayName, enabled: false }); } };
}
