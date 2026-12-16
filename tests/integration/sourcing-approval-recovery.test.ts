import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { getSourcingRun, startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { runSourcingWorkerCycle } from "../../src/server/sourcing/worker";
import { saveContact, setContactArchived } from "../../src/server/suppliers/service";
import { day } from "../fixtures/sourcing/auto-recommendation";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery, expectAppError, tempStore } from "./helpers";

afterAll(closePool);

it("invalidates a pending batch when its recipient is archived and only re-batches to a newly eligible contact", async () => {
  const store = await tempStore();
  const now = new Date();
  const tag = randomUUID().slice(0, 8);
  const code = `recovery.${tag}`;
  const term = `recovery conduit ${tag}`;
  const vendors = [1, 2].map((i) => ({ name: `Recovery supplier ${i} ${tag} (synthetic)`, email: `desk-${i}@${tag}.recovery.example` }));
  await importSupplierDirectory(avery, {
    categories: [{ code, name: code, terms: [term] }],
    suppliers: vendors.map((v) => ({ name: v.name, contacts: [{ name: "Synthetic desk", email: v.email, rfqDefault: true }],
      capabilities: [{ category: code }], servicePostalPrefixes: ["787"] })),
  });
  const mailbox = await configureSourcingMailbox(avery, { address: `recovery-${tag}@buyer.example`, displayName: "Recovery", enabled: true });
  const adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  const db = getPool();
  try {
    const { runId } = await startSourcingFromTakeoff(store, avery,
      electricalJob({ jobReference: `RECOVERY-${tag}`, needBy: day(now, 40), responseDue: day(now, 5) }),
      { filename: "recovery.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\nC-1,${term},EMT,10,EA,\n`) });
    await cycle();
    const first = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    expect(first.items.map((i) => i.contact_email).sort()).toEqual(vendors.map((v) => v.email).sort());
    const archivedItem = first.items.find((i) => i.contact_email === vendors[0]!.email)!;

    await setContactArchived(avery, archivedItem.contact_id, true);

    const { rows: [old] } = await db.query(
      "select status, invalidated_reason from sourcing_batch_approvals where org_id = $1 and id = $2", [avery.orgId, first.approvalId]);
    expect(old).toEqual({ status: "invalidated", invalidated_reason: "contact_archived" });
    const run = await getSourcingRun(avery, runId);
    expect(run.status).toBe("needs_batch_approval");
    expect(run.exceptions).toEqual(expect.arrayContaining([expect.objectContaining({
      kind: "contact_archived", severity: "blocking", message: expect.stringContaining(vendors[0]!.name),
    })]));
    expect(run.exceptions.find((e) => e.kind === "contact_archived")).not.toHaveProperty("resolution");
    await expectAppError(approveBatch(avery, runId, {
      approvalId: first.approvalId, expectedBatchSha256: first.batchSha256, mailboxId: mailbox.id,
    }), "conflict");
    await expectAppError(prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id }), "conflict");

    const replacement = await saveContact(avery, archivedItem.supplier_id, null, {
      name: "Replacement desk", email: `replacement@${tag}.recovery.example`,
    });
    const second = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    expect(second.approvalId).not.toBe(first.approvalId);
    expect(second.batchSha256).not.toBe(first.batchSha256);
    expect(second.items.find((i) => i.supplier_id === archivedItem.supplier_id)).toMatchObject({
      contact_id: replacement.id, contact_email: `replacement@${tag}.recovery.example`,
    });
    const archivedExceptions = async () => (await getSourcingRun(avery, runId)).exceptions.filter((e) => e.kind === "contact_archived");
    expect(await archivedExceptions()).toEqual([expect.objectContaining({
      severity: "blocking", resolution: expect.stringContaining("no longer holds the run"),
    })]);
    await expectAppError(approveBatch(avery, runId, {
      approvalId: first.approvalId, expectedBatchSha256: first.batchSha256, mailboxId: mailbox.id,
    }), "conflict");
    expect(adapter.sends).toEqual([]);

    await approveBatch(avery, runId, { approvalId: second.approvalId, expectedBatchSha256: second.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: second.coverageWarningIds });
    await cycle();
    expect(adapter.sends.map((s) => s.recipientEmail).sort())
      .toEqual([vendors[1]!.email, `replacement@${tag}.recovery.example`].sort());
  } finally {
    await configureSourcingMailbox(avery, { address: `recovery-${tag}@buyer.example`, displayName: "Recovery", enabled: false, id: mailbox.id });
  }
});
