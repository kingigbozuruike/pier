import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { getSourcingRun, startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { renderDecisionTrace } from "../../src/server/sourcing/trace";
import { runSourcingWorkerCycle } from "../../src/server/sourcing/worker";
import { day } from "../fixtures/sourcing/auto-recommendation";
import { electricalJob } from "../fixtures/sourcing/harness";
import { quoteText, textQuotePdf } from "../fixtures/sourcing/quote-evidence";
import { avery, tempStore } from "./helpers";

afterAll(closePool);

it("replays one three-lot takeoff through one approval, scoped once-only sends, PDF/email replies and an automatic complete plan", async () => {
  const store = await tempStore();
  const now = new Date();
  const lots = [
    { code: "golden.wire", term: "golden copper wire", spec: "UL 83", qty: "10", unit: "FT", price: 2 },
    { code: "golden.lighting", term: "golden LED lighting", spec: "4000K", qty: "4", unit: "EA", price: 10 },
    { code: "golden.devices", term: "golden duplex devices", spec: "20A", qty: "8", unit: "EA", price: 4 },
  ];
  const vendors = lots.flatMap((lot) => [0, 1].map((i) => ({
    lot, name: `${lot.code} supplier ${i + 1} (synthetic)`,
    email: `supplier-${i + 1}@${lot.code}.example`, price: lot.price + i,
  })));
  await importSupplierDirectory(avery, {
    categories: lots.map((lot) => ({ code: lot.code, name: lot.code, terms: [lot.term] })),
    suppliers: vendors.map((v) => ({ name: v.name, contacts: [{ name: "Synthetic desk", email: v.email, rfqDefault: true }],
      capabilities: [{ category: v.lot.code }], servicePostalPrefixes: ["787"] })),
  });
  const mailbox = await configureSourcingMailbox(avery, { address: `golden-${randomUUID()}@buyer.example`, displayName: "Synthetic golden run", enabled: true });
  let adapter = new SyntheticMailAdapter();
  const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => now });
  try {
    const { runId } = await startSourcingFromTakeoff(store, avery,
      electricalJob({ jobReference: `GOLDEN-${randomUUID()}`, needBy: day(now, 40), responseDue: day(now, 5) }),
      { filename: "golden-wire-lighting-devices.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\n" +
        lots.map((l, i) => `G-${i + 1},${l.term},${l.spec},${l.qty},${l.unit},Synthetic only`).join("\n") + "\n") });
    const read = () => getSourcingRun(avery, runId);
    await cycle();
    const planned = await read();
    expect(planned.status).toBe("needs_batch_approval");
    expect(planned.plan?.lots).toHaveLength(3);
    expect(planned.plan?.lots.every((lot) => lot.eligibleCount === 2 && lot.invitedCount === 2)).toBe(true);
    const batch = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    await cycle();
    expect(adapter.sends).toEqual([]);
    expect((await getPool().query("select id from outbound_messages where run_id = $1", [runId])).rows).toEqual([]);
    expect(batch.coverageWarningIds).toEqual([]);
    await approveBatch(avery, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id });
    await cycle();
    const sends = adapter.sends;
    const payloads = (requests: readonly typeof sends[number][]) => requests.map(({ idempotencyKey, recipientName, recipientEmail, subject, bodyText, rfqReference }) =>
      ({ idempotencyKey, recipientName, recipientEmail, subject, bodyText, rfqReference })).sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey));
    const { rows: approvedItems } = await getPool().query(
      `select 'sourcing-rfq:' || i.id::text as "idempotencyKey", i.contact_name as "recipientName", i.contact_email as "recipientEmail",
              i.subject, i.body_text as "bodyText", i.rfq_reference as "rfqReference"
         from sourcing_batch_items i join sourcing_batch_approvals a on a.org_id = i.org_id and a.id = i.approval_id
        where a.org_id = $1 and a.run_id = $2 and a.status = 'approved'`, [avery.orgId, runId]);
    const expectedPayloads = payloads(approvedItems);
    expect(expectedPayloads.map((p) => p.recipientEmail).sort()).toEqual(vendors.map((v) => v.email).sort());
    expect(payloads(sends)).toEqual(expectedPayloads);
    const { rows: sent } = await getPool().query(`select o.*,
      (select json_agg(json_build_object('quantity', l.quantity::text, 'unit', l.unit, 'spec', l.spec) order by l.position)
       from rfq_lines l where l.org_id = o.org_id and l.rfq_revision_id = o.rfq_revision_id) as lines
      from outbound_messages o where o.org_id = $1 and o.run_id = $2 order by o.recipient_email`, [avery.orgId, runId]);
    expect(sent).toHaveLength(6);
    for (const [index, message] of sent.entries()) {
      const vendor = vendors.find((v) => v.email === message.recipient_email)!;
      expect(message.lines).toEqual([{ quantity: expect.any(String), unit: vendor.lot.unit, spec: vendor.lot.spec }]);
      expect(Number(message.lines[0].quantity)).toBe(Number(vendor.lot.qty));
      const request = sends.find((s) => s.recipientEmail === vendor.email)!;
      expect(request.bodyText).toContain(vendor.lot.term);
      for (const other of lots.filter((l) => l !== vendor.lot)) expect(request.bodyText).not.toContain(other.term);
      const text = quoteText({ reference: message.rfq_reference, through: day(now, 21), deliveryBy: day(now, 30),
        price: vendor.price, freight: 1, total: Number(vendor.lot.qty) * vendor.price + 1, lines: message.lines });
      adapter.pushInbound(mailbox, { providerMessageId: `golden-${message.id}`, providerThreadId: message.provider_thread_id,
        inReplyTo: message.provider_message_id, senderEmail: vendor.email, recipientEmail: mailbox.address,
        subject: `Re: ${message.subject}`, receivedAt: now,
        bodyText: index === 0 ? "Quote attached." : text,
        attachments: index === 0 ? [{ filename: "golden-quote.pdf", contentType: "application/pdf", bytes: textQuotePdf(text) }] : [],
      });
    }
    await cycle();
    const recommendationInputs = async () => (await getPool().query(
      "select version_no, input_sha256, input from sourcing_run_recommendations where org_id = $1 and run_id = $2 order by version_no",
      [avery.orgId, runId])).rows;
    const first = { run: await read(), inputs: await recommendationInputs() };
    expect(first.run).toMatchObject({ status: "recommendation_ready", recommendations: [{ versionNo: 1, triggerKind: "sufficient_evidence", planStatus: "recommended" }] });
    expect(first.run.recommendations[0]!.lotEvidence).toHaveLength(3);
    expect(first.run.recommendations[0]!.lotEvidence.every((lot) => lot.comparableOffers === 2)).toBe(true);
    const best = first.run.recommendations[0]!.result.sourcingPlan!.best!;
    expect(best).toMatchObject({ landedTotal: "95.00", supplierCount: 3 });
    expect(best.offers.flatMap((o) => o.assignments).map((a) => a.requested.description).sort()).toEqual(lots.map((l) => l.term).sort());
    expect(best.offers.every((o) => o.evidence.artifactId && o.assignments.every((a) => a.quoteLine.sourceRef))).toBe(true);
    const { rows: quotes } = await getPool().query(`select q.status, q.reviewed_by, q.automatic_parser, q.artifact_id, a.id as attachment_id
      from quote_revisions q join rfqs f on f.org_id = q.org_id and f.id = q.rfq_id
      left join inbound_attachments a on a.org_id = q.org_id and a.artifact_id = q.artifact_id
      where f.org_id = $1 and f.package_id = $2`, [avery.orgId, first.run.packageId]);
    expect(quotes).toHaveLength(6);
    expect(quotes.every((q) => q.status === "reviewed" && q.reviewed_by === null && q.automatic_parser === "pier-quote-v1")).toBe(true);
    expect(quotes.filter((q) => q.attachment_id)).toHaveLength(1);
    const trace = renderDecisionTrace(first.run);
    for (const vendor of vendors) expect(trace).toContain(vendor.email);
    expect(first.inputs[0]!.input.offers).toHaveLength(6);
    const { rows: buyerActions } = await getPool().query(
      `select event_type from audit_events where org_id = $1 and actor_user_id = $2
          and occurred_at > (select approved_at from sourcing_batch_approvals where org_id = $1 and run_id = $4 and status = 'approved')
          and (package_id = $3 or metadata->>'runId' = $4::text)`, [avery.orgId, avery.userId, first.run.packageId, runId]);
    expect(buyerActions).toEqual([]); // Headless: no hidden buyer quote entry or manual review after the one approval.
    expect((await getPool().query("select id from sourcing_batch_approvals where run_id = $1 and status = 'approved'", [runId])).rows).toHaveLength(1);
    adapter = new SyntheticMailAdapter(); // Restart/replay does not send another message or rewrite v1.
    await closePool();
    await cycle();
    expect(adapter.sends).toEqual([]);
    expect(payloads([...sends, ...adapter.sends])).toEqual(expectedPayloads);
    const replay = { run: await read(), inputs: await recommendationInputs() };
    expect(replay.run.recommendations).toEqual(first.run.recommendations);
    expect(replay.inputs).toEqual(first.inputs);
    expect((await getPool().query("select attempts from outbound_messages where run_id = $1", [runId])).rows.every((m) => m.attempts === 1)).toBe(true);
  } finally {
    await configureSourcingMailbox(avery, { id: mailbox.id, address: mailbox.address, displayName: mailbox.displayName, enabled: false });
  }
});
