import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { preparePendingBatches } from "../../src/server/sourcing/prepare-pending";
import { getSourcingRun, startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalDirectory, electricalJob } from "../fixtures/sourcing/harness";
import { avery, expectAppError, tempStore } from "./helpers";

afterAll(closePool);

it("refreshes a changed draft recipient, rejects the old approval and does not prepare unchanged drafts repeatedly", async () => {
  await importSupplierDirectory(avery, electricalDirectory());
  const mailbox = await configureSourcingMailbox(avery, { address: `${randomUUID()}@batch-recovery.example`, displayName: "Synthetic batch recovery", enabled: true });
  const otherMailbox = await configureSourcingMailbox(avery, { address: `${randomUUID()}@other-batch.example`, displayName: "Other synthetic mailbox", enabled: true });
  let originalContact: { id: string; email: string } | undefined;
  try {
    const run = await startSourcingFromTakeoff(await tempStore(), avery, electricalJob({ jobReference: `RECIPIENT-${randomUUID()}` }), {
      filename: "wire.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\nW-1,THHN copper building wire,UL 83,10,FT,Synthetic only\n"),
    });
    await drainJobs(JOB_DEFINITIONS);
    const initial = await prepareApprovalBatch(avery, run.runId, { mailboxId: mailbox.id });
    const item = initial.items[0]!;
    originalContact = { id: item.contact_id, email: item.contact_email };
    const newEmail = `${randomUUID()}@updated-recipient.example`;
    await getPool().query("update supplier_contacts set email = $2 where id = $1", [item.contact_id, newEmail]);
    const approve = (batch: typeof initial) => approveBatch(avery, run.runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
    await expectAppError(approve(initial), "conflict");
    await preparePendingBatches();
    expect((await getPool().query("select status from sourcing_batch_approvals where id = $1", [initial.approvalId])).rows[0]?.status).toBe("invalidated");
    const current = await prepareApprovalBatch(avery, run.runId, { mailboxId: mailbox.id });
    expect(current.batchVersion).toBe(initial.batchVersion + 1);
    expect(current.mailbox.id).toBe(mailbox.id);
    expect(current.items.find((i) => i.contact_id === item.contact_id)?.contact_email).toBe(newEmail);
    expect((await getSourcingRun(avery, run.runId)).status).toBe("needs_batch_approval");
    expect((await getPool().query("select id from outbound_messages where run_id = $1", [run.runId])).rows).toEqual([]);
    const before = (await getPool().query("select * from rfq_revisions where id = any($1::uuid[]) order by id", [current.items.map((i) => i.rfq_revision_id)])).rows;
    await preparePendingBatches();
    expect((await getPool().query("select * from rfq_revisions where id = any($1::uuid[]) order by id", [current.items.map((i) => i.rfq_revision_id)])).rows).toEqual(before);
    await expectAppError(approve(initial), "conflict");
    await approve(current);
    expect((await getPool().query("select status from sourcing_batch_approvals where id = $1", [current.approvalId])).rows[0]?.status).toBe("approved");
  } finally {
    if (originalContact) await getPool().query("update supplier_contacts set email = $2 where id = $1", [originalContact.id, originalContact.email]);
    for (const mb of [mailbox, otherMailbox]) await configureSourcingMailbox(avery, { id: mb.id, address: mb.address, displayName: mb.displayName, enabled: false });
  }
});
