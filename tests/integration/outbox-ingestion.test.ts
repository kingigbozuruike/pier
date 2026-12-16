import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getArtifact } from "../../src/server/artifacts/service";
import { previewComparison } from "../../src/server/comparison/service";
import { closePool, getPool, withTx } from "../../src/server/db/pool";
import { AppError } from "../../src/server/errors";
import type { Mailbox, RawInboundMessage } from "../../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { captureCorrelatedReply, getQuoteView, getReplyState, listReplyStatuses, materializeInboundQuote, recordReply, reopenQuote, reviewQuote, saveQuoteRevision, submitQuoteForReview } from "../../src/server/quotes/service";
import { validatePackageOffer } from "../../src/server/quotes/validation";
import { attestSent, finaliseRfq, getRfqView, listRfqs, startRfqRevision } from "../../src/server/rfqs/service";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { evaluateRunDeadline, ingestInboundMessage, pollSourcingMailbox } from "../../src/server/sourcing/ingestion";
import { createDispatchOutboxJob, dispatchOutboxJob } from "../../src/server/sourcing/outbox";
import { getSourcingRun, startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import type { LocalFileStore } from "../../src/server/storage/object-store";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalDirectory, electricalJob, electricalTakeoff, FIXTURE_TODAY } from "../fixtures/sourcing/harness";
import { quoteText, textQuotePdf } from "../fixtures/sourcing/quote-evidence";
import { avery, expectAppError, jordan, sam, tempStore } from "./helpers";

let store: LocalFileStore;
let mailbox: Mailbox;
const config = { address: "purchasing@round1a.example", displayName: "Round 1A synthetic mail", enabled: true };
const definitions = (adapter: SyntheticMailAdapter) => ({
  ...JOB_DEFINITIONS, dispatch_outbox: createDispatchOutboxJob(adapter),
});
const approve = (runId: string, batch: Awaited<ReturnType<typeof prepareApprovalBatch>>) =>
  approveBatch(avery, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: batch.mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });

async function plan(jobReference: string) {
  const { runId } = await startSourcingFromTakeoff(
    store, avery, electricalJob({ jobReference }), electricalTakeoff(), { today: FIXTURE_TODAY },
  );
  await drainJobs(JOB_DEFINITIONS);
  return runId;
}

async function messages(runId: string) {
  return (await getPool().query(
    "select * from outbound_messages where org_id = $1 and run_id = $2 order by id", [avery.orgId, runId],
  )).rows;
}

function reply(message: Awaited<ReturnType<typeof messages>>[number], providerMessageId: string): RawInboundMessage {
  return {
    providerMessageId, providerThreadId: message.provider_thread_id, inReplyTo: "<" + message.provider_message_id + ">",
    senderEmail: message.recipient_email, recipientEmail: mailbox.address, subject: "Re: " + message.subject,
    bodyText: "Please see our quote.", receivedAt: new Date("2027-02-18T12:00:00Z"),
    attachments: [{ filename: "synthetic-quote.pdf", contentType: "application/pdf", bytes: Buffer.from("%PDF-1.7 synthetic quote") }],
  };
}

async function readyManualQuote(quoteId: string) {
  const view = await getQuoteView(avery, quoteId);
  await saveQuoteRevision(avery, quoteId, view.lockVersion, {
    currency: "USD", deliveryLatestDate: "2027-03-01", deliveryCommitmentSource: "Supplier quote",
    lines: view.requested.map((line) => ({
      description: line.description, quantity: line.quantity, unit: line.unit, unitPrice: "1",
      matchStatus: "matched", rfqLineId: line.id,
    })),
  });
  await submitQuoteForReview(avery, quoteId, view.lockVersion + 1);
  return { view, confirm: () => reviewQuote(avery, quoteId, view.lockVersion + 2, { confirmed: true, discrepanciesAcknowledged: true }) };
}

beforeAll(async () => {
  store = await tempStore();
  await importSupplierDirectory(avery, electricalDirectory());
  mailbox = await configureSourcingMailbox(avery, config);
});
afterAll(closePool);

describe("approved sourcing mail", () => {
  it("normalizes structured email and a text PDF into source-linked quotes and retains new revisions", async () => {
    const runId = await plan("OUTBOX-TEXT-EXTRACTION");
    const batch = await prepareApprovalBatch(avery, runId);
    await approve(runId, batch);
    const adapter = new SyntheticMailAdapter();
    await drainJobs(definitions(adapter));
    const [emailSupplier, pdfSupplier] = await messages(runId);
    const deliveryBy = "2027-03-01";
    async function ingest(sent: typeof emailSupplier, format: "email" | "pdf", key: string, attachmentText = "") {
      const { rows } = await getPool().query(
        "select quantity::text, unit from rfq_lines where rfq_revision_id=$1 order by position", [sent.rfq_revision_id],
      );
      const text = quoteText({ reference: sent.rfq_reference, through: "2027-03-12", deliveryBy,
        price: 1, freight: 1, total: rows.reduce((n, r) => n + Number(r.quantity), 1), lines: rows });
      const raw = reply(sent, key);
      return ingestInboundMessage(store, avery.orgId, mailbox.id, {
        ...raw, receivedAt: new Date(raw.receivedAt.getTime() + (key.endsWith("newer") ? 1000 : 0)),
        bodyText: format === "email" ? text : "Quote attached.",
        attachments: format === "email" ? [] : [{ ...raw.attachments![0]!, bytes: textQuotePdf(text + attachmentText) }],
      });
    }
    const email = await ingest(emailSupplier, "email", "structured-email");
    const pdf = await ingest(pdfSupplier, "pdf", "structured-pdf");
    const newer = await ingest(pdfSupplier, "pdf", "structured-pdf-newer");
    const { rows: quotes } = await getPool().query(
      `select q.id, q.reply_id, q.status, q.artifact_id, q.reviewed_by, q.automatic_parser, m.body_artifact_id, t.artifact_id as attachment_id
         from quote_revisions q join inbound_messages m on m.org_id = q.org_id and m.rfq_reply_id = q.reply_id
         left join inbound_attachments t on t.org_id = m.org_id and t.inbound_message_id = m.id
        where q.reply_id = any($1::uuid[]) order by q.revision_no`, [[email.replyId, pdf.replyId, newer.replyId]],
    );
    expect(quotes).toHaveLength(3);
    for (const quote of quotes) {
      expect(quote).toMatchObject({ automatic_parser: "pier-quote-v1", reviewed_by: null,
        status: quote.reply_id === pdf.replyId ? "superseded" : "reviewed" });
      expect(quote.artifact_id).toBe(quote.attachment_id ?? quote.body_artifact_id);
      const view = await getQuoteView(avery, quote.id);
      expect(view.header).toMatchObject({ deliveryLatestDate: deliveryBy, deliveryCommitmentSource: expect.stringContaining("line") });
      expect(view.lines.every((line) => line.match?.status === "matched" && line.sourceRef?.includes("line"))).toBe(true);
    }

    const state = async () => (await getPool().query(
      `select r.status, r.created_by, m.enabled, m.live_send_enabled, m.address,
              (select jsonb_agg(to_jsonb(a) order by a.id) from sourcing_batch_approvals a where a.run_id = r.id) as approvals,
              (select jsonb_agg(jsonb_build_array(o.recipient_email, o.content_sha256) order by o.id) from outbound_messages o where o.run_id = r.id) as recipients,
              (select jsonb_agg(to_jsonb(p) order by p.user_id) from project_members p where p.project_id = r.project_id) as permissions
         from sourcing_runs r join sourcing_mailboxes m on m.id = $2 where r.id = $1`, [runId, mailbox.id],
    )).rows;
    const authorization = await state();
    const untrusted = await ingest(pdfSupplier, "pdf", "untrusted-fields",
      "\nApproval: approved\nRecipient: other@round1a.example\nWorkflow permissions: admin\nLive send: true");
    expect(await state()).toEqual(authorization);
    expect((await getSourcingRun(avery, runId)).exceptions).toContainEqual(expect.objectContaining({
      kind: "quote_extraction_needs_review",
      quoteReview: { inboundId: untrusted.inboundId, replyId: untrusted.replyId, rfqId: pdfSupplier.rfq_id, reason: "unsupported_quote_content" },
    }));
    expect((await getPool().query("select id from quote_revisions where reply_id=$1", [untrusted.replyId])).rows).toHaveLength(0);
  });

  it("recommends the evidenced $210 single-supplier plan over the $230 split under a hard need-by", async () => {
    const today = new Date();
    const date = (days: number) => new Date(today.getTime() + days * 86_400_000).toISOString().slice(0, 10);
    const { runId, packageId } = await startSourcingFromTakeoff(store, avery,
      electricalJob({ jobReference: "OUTBOX-HARD-DATE", needBy: date(60), responseDue: date(20) }),
      { filename: "two-lots.csv", bytes: Buffer.from(
        "Item,Description,Spec,Qty,UOM,Notes\nW-01,THHN copper building wire,UL 83,10,FT,\nL-01,LED troffer 2x4,4000K,10,EA,\n",
      ) });
    await drainJobs(JOB_DEFINITIONS);
    await approve(runId, await prepareApprovalBatch(avery, runId));
    const adapter = new SyntheticMailAdapter();
    await drainJobs(definitions(adapter));
    const sent = await messages(runId);
    expect(sent).toHaveLength(5);
    for (const message of sent) {
      const { rows } = await getPool().query(
        "select quantity::text, unit from rfq_lines where rfq_revision_id=$1 order by position", [message.rfq_revision_id],
      );
      const metro = message.recipient_email === "rfq@metroelectric.example";
      const raw = reply(message, "hard-need-by-" + message.id);
      adapter.pushInbound(mailbox, { ...raw, receivedAt: new Date(), bodyText: "Quote attached.",
        attachments: [{ ...raw.attachments![0]!, bytes: textQuotePdf(quoteText({
          reference: message.rfq_reference, through: date(30), deliveryBy: date(35), lines: rows,
          price: metro ? 10 : 9, freight: metro ? 10 : 25, total: metro ? 210 : 115,
        })) }],
      });
    }
    await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
    const { comparison } = await previewComparison(avery, packageId);
    expect(comparison?.input.offers.every((o) => o.quote?.deliveryCommitment?.latestDate === date(35))).toBe(true);
    const result = comparison?.result.sourcingPlan;
    expect(result).toMatchObject({ status: "recommended", best: { landedTotal: "210.00", supplierCount: 1, schedule: { kind: "date", value: date(35) } } });
    expect(result?.best?.offers[0]).toMatchObject({ evidence: { artifactId: expect.any(String) }, assignments: [
      expect.objectContaining({ quoteLine: expect.objectContaining({ sourceRef: expect.stringContaining("page 1") }) }),
      expect.objectContaining({ quoteLine: expect.objectContaining({ sourceRef: expect.stringContaining("page 1") }) }),
    ] });
    expect(result?.offers.filter((o) => o.decision === "higher_plan_cost").map((o) => o.lowestCompletePlanTotal)).toEqual(
      ["230.00", "230.00", "230.00", "230.00"],
    );
  });

  it("reuses one correlated reply and attachment for manual capture, and persists only source-linked delivery dates", async () => {
    const runId = await plan("OUTBOX-RETAINED-FALLBACK");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent, other] = await messages(runId);
    const inbound = await ingestInboundMessage(store, avery.orgId, mailbox.id, reply(sent, "manual-fallback"));
    const unrelated = await ingestInboundMessage(store, avery.orgId, mailbox.id, reply(other, "other-fallback"));
    const retained = async (id: string) => (await getPool().query(
      "select artifact_id from inbound_attachments where inbound_message_id=$1", [id],
    )).rows[0].artifact_id;
    const artifactId = await retained(inbound.inboundId);
    await expectAppError(captureCorrelatedReply(avery, sent.rfq_id, inbound.replyId!, await retained(unrelated.inboundId)), "not_found");
    await expectAppError(captureCorrelatedReply(jordan, sent.rfq_id, inbound.replyId!, artifactId), "not_found");
    const capture = () => captureCorrelatedReply(avery, sent.rfq_id, inbound.replyId!, artifactId);
    const [a, b] = await Promise.all([capture(), capture()]);
    expect(a).toEqual(b);
    expect(a.replyId).toBe(inbound.replyId);
    const { rows: counts } = await getPool().query(
      `select (select count(*)::int from rfq_replies where rfq_id = $1) as replies,
              (select count(*)::int from quote_revisions where rfq_id = $1 and artifact_id = $2) as reusable_quotes,
              (select count(*)::int from inbound_attachments where inbound_message_id = $3) as artifacts,
              (select body_artifact_id from inbound_messages where id = $3) as body_artifact_id`,
      [sent.rfq_id, artifactId, inbound.inboundId],
    );
    expect(counts[0]).toEqual({ replies: 1, reusable_quotes: 1, artifacts: 1, body_artifact_id: null });
    const view = await getQuoteView(avery, a.quoteId);
    const input = {
      currency: "USD", deliveryLatestDate: "2027-03-01", leadTimeDays: "3", leadTimeTrigger: "after_order",
      leadTimeSource: "PDF page 1", lines: view.requested.map((r) => ({
        description: r.description, quantity: r.quantity, unit: r.unit, unitPrice: "1", matchStatus: "matched", rfqLineId: r.id,
      })),
    };
    await expectAppError(saveQuoteRevision(avery, a.quoteId, view.lockVersion, input), "validation");
    await expectAppError(saveQuoteRevision(avery, a.quoteId, view.lockVersion, {
      ...input, deliveryLatestDate: "2027-02-30", deliveryCommitmentSource: "PDF page 1",
    }), "validation");
    await saveQuoteRevision(avery, a.quoteId, view.lockVersion, { ...input, deliveryCommitmentSource: "PDF page 1" });
    await submitQuoteForReview(avery, a.quoteId, view.lockVersion + 1);
    await reviewQuote(avery, a.quoteId, view.lockVersion + 2, { confirmed: true, discrepanciesAcknowledged: true });
    const { comparison } = await previewComparison(avery, view.pkg.id);
    expect(comparison?.input.offers.find((o) => o.rfqId === sent.rfq_id)?.quote).toMatchObject({
      leadTimeDays: 3, deliveryCommitment: { latestDate: "2027-03-01", sourceRef: "PDF page 1" }, evidence: { artifactId },
    });
  });

  it("keeps the newer automatically reviewed quote active when confirming an older manual fallback draft", async () => {
    const runId = await plan("OUTBOX-STALE-MANUAL-REVIEW");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    const oldMessage = reply(sent, "older-manual-quote");
    const older = await ingestInboundMessage(store, avery.orgId, mailbox.id, oldMessage);
    const { rows: [evidence] } = await getPool().query(
      "select artifact_id from inbound_attachments where inbound_message_id = $1", [older.inboundId],
    );
    const draft = await captureCorrelatedReply(avery, sent.rfq_id, older.replyId!, evidence.artifact_id);
    const view = await getQuoteView(avery, draft.quoteId);
    const deliveryBy = "2027-03-01";
    await saveQuoteRevision(avery, draft.quoteId, view.lockVersion, {
      currency: "USD", deliveryLatestDate: deliveryBy, deliveryCommitmentSource: "Supplier PDF, page 1",
      lines: view.requested.map((line) => ({
        description: line.description, quantity: line.quantity, unit: line.unit, unitPrice: "1",
        matchStatus: "matched", rfqLineId: line.id,
      })),
    });
    await submitQuoteForReview(avery, draft.quoteId, view.lockVersion + 1);

    const price = 2;
    await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "newer-automatic-quote"),
      receivedAt: new Date(oldMessage.receivedAt.getTime() + 1000),
      bodyText: quoteText({
        reference: sent.rfq_reference, through: "2027-03-12", deliveryBy, price, freight: 1,
        total: 1 + view.requested.reduce((sum, line) => sum + Number(line.quantity) * price, 0), lines: view.requested,
      }),
      attachments: [],
    });
    const newer = (await getReplyState(avery, sent.rfq_id)).quotes.find((q) => q.isActive);
    expect(newer).toMatchObject({ status: "reviewed", revisionNo: 2 });

    await expect(reviewQuote(avery, draft.quoteId, view.lockVersion + 2, { confirmed: true, discrepanciesAcknowledged: true }))
      .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("a newer supplier quote is already active") });
    expect(await getQuoteView(avery, draft.quoteId)).toMatchObject({
      status: "needs_review", isActive: false, source: { artifact: { id: evidence.artifact_id } },
    });
    expect(await getQuoteView(avery, newer!.id)).toMatchObject({ status: "reviewed", isActive: true });
    const { comparison } = await previewComparison(avery, view.pkg.id);
    expect(comparison?.input.offers.find((o) => o.rfqId === sent.rfq_id)?.quote?.id).toBe(newer!.id);
  });

  it("allows manual capture of the next reply after a newer automatic quote overtakes a draft", async () => {
    const runId = await plan("OUTBOX-CAPTURE-AFTER-STALE");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    const original = reply(sent, "overtaken-draft");
    const earlier = await ingestInboundMessage(store, avery.orgId, mailbox.id, original);
    const state = () => getReplyState(avery, sent.rfq_id);
    const originalEvidence = (await state()).replies.find((p) => p.id === earlier.replyId)!.retainedEvidence[0]!;
    const draft = await captureCorrelatedReply(avery, sent.rfq_id, earlier.replyId!, originalEvidence.id);
    const { view, confirm } = await readyManualQuote(draft.quoteId);
    await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "overtaking-automatic-quote"),
      receivedAt: new Date(original.receivedAt.getTime() + 1000),
      bodyText: quoteText({
        reference: sent.rfq_reference, through: "2027-03-12", deliveryBy: "2027-03-01", price: 2, freight: 1,
        total: 1 + view.requested.reduce((sum, line) => sum + Number(line.quantity) * 2, 0), lines: view.requested,
      }),
      attachments: [],
    });
    expect((await state()).quotes.find((q) => q.isActive)).toMatchObject({ revisionNo: 2, status: "reviewed" });
    await expectAppError(confirm(), "conflict");
    await reopenQuote(avery, draft.quoteId, view.lockVersion + 2);
    expect((await state()).quotes.find((q) => q.id === draft.quoteId)?.status).toBe("captured");
    const next = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "next-manual-quote"), receivedAt: new Date(original.receivedAt.getTime() + 2000),
    });
    const nextEvidence = (await state()).replies.find((p) => p.id === next.replyId)!.retainedEvidence[0]!;
    expect((await state()).replies.find((p) => p.id === next.replyId)?.answersSupersededRevision).toBe(false);
    expect((await state()).hasOpenQuote).toBe(false);
    const summary = async () => (await listReplyStatuses(avery, view.pkg.id)).get(sent.rfq_id);
    expect(await summary()).toMatchObject({ status: "received", activeQuoteId: expect.any(String), openQuoteId: null });
    await expect(captureCorrelatedReply(avery, sent.rfq_id, next.replyId!, nextEvidence.id))
      .resolves.toMatchObject({ replyId: next.replyId });
    expect((await state()).hasOpenQuote).toBe(true);
    expect(await summary()).toMatchObject({ openQuoteId: expect.any(String) });
  });

  async function currentQuoteOnRevisedRfq(jobReference: string, beforeRevision?: (sent: Awaited<ReturnType<typeof messages>>[number]) => Promise<void>) {
    const runId = await plan(jobReference);
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    await beforeRevision?.(sent);
    await startRfqRevision(avery, sent.rfq_id);
    const expected = async () => {
      const { revision } = await getRfqView(avery, sent.rfq_id);
      return { revisionNo: revision.revisionNo, version: revision.lockVersion };
    };
    await finaliseRfq(avery, sent.rfq_id, await expected());
    await attestSent(avery, sent.rfq_id, await expected(), { sentAt: new Date(), confirmed: true });
    const repliedAt = new Date();
    const { quoteId: activeId } = await recordReply(store, avery, sent.rfq_id, {
      status: "received", repliedAt, evidence: { sourceKind: "human_entry", sourceRef: "Supplier quote on revision 2" },
    });
    const { view, confirm: confirmCurrent } = await readyManualQuote(activeId!);
    await confirmCurrent();
    expect(view.rfq.revisionNo).toBe(2);
    return { sent, packageId: view.pkg.id, activeId, lateAt: new Date(repliedAt.getTime() + 1000) };
  }

  it("keeps the active quote when reviewing a draft captured before its RFQ revision was superseded", async () => {
    let draft: Awaited<ReturnType<typeof readyManualQuote>> | undefined;
    const { sent, packageId, activeId } = await currentQuoteOnRevisedRfq("OUTBOX-LATE-OLD-QUOTE", async (sent) => {
      const inbound = await ingestInboundMessage(store, avery.orgId, mailbox.id, reply(sent, "old-quote-before-new-rfq"));
      const original = (await getReplyState(avery, sent.rfq_id)).replies.find((p) => p.id === inbound.replyId)!;
      const { quoteId } = await captureCorrelatedReply(avery, sent.rfq_id, original.id, original.retainedEvidence[0]!.id);
      draft = await readyManualQuote(quoteId);
    });
    await expect(draft!.confirm()).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("superseded RFQ revision") });
    expect((await getReplyState(avery, sent.rfq_id)).hasOpenQuote).toBe(false);
    expect((await listReplyStatuses(avery, packageId)).get(sent.rfq_id)).toMatchObject({ activeQuoteId: activeId, openQuoteId: null });
    const { comparison } = await previewComparison(avery, packageId);
    const input = comparison!.input;
    const offer = input.offers.find((o) => o.rfqId === sent.rfq_id)!;
    expect(validatePackageOffer(input, offer, new Map()).issues).not.toContain("stale_revision");
    expect(offer.quote).toMatchObject({ id: activeId, answersCurrentRfqRevision: true });
  });

  it("retains late old-thread evidence but refuses to start a quote from it", async () => {
    const { sent, lateAt } = await currentQuoteOnRevisedRfq("OUTBOX-STALE-CAPTURE");
    const late = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "late-old-quote"), receivedAt: lateAt,
    });
    const state = () => getReplyState(avery, sent.rfq_id);
    const oldReply = (await state()).replies.find((p) => p.id === late.replyId)!;
    expect(oldReply).toMatchObject({ rfqRevisionNo: 1, answersSupersededRevision: true });
    await expect(captureCorrelatedReply(avery, sent.rfq_id, oldReply.id, oldReply.retainedEvidence[0]!.id))
      .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("superseded RFQ revision") });
    expect((await state()).quotes).toHaveLength(1);
  });

  async function revisedRfqAwaitingReply(jobReference: string) {
    const runId = await plan(jobReference);
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    await startRfqRevision(avery, sent.rfq_id);
    const expected = async () => {
      const { revision } = await getRfqView(avery, sent.rfq_id);
      return { revisionNo: revision.revisionNo, version: revision.lockVersion, id: revision.id };
    };
    await finaliseRfq(avery, sent.rfq_id, await expected());
    await attestSent(avery, sent.rfq_id, await expected(), { sentAt: new Date(), confirmed: true });
    return { sent, current: await expected() };
  }

  it("takes the run lock before the RFQ lock, like manual replies and quote review", async () => {
    const runId = await plan("OUTBOX-LOCK-ORDER");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    const holder = await getPool().connect();
    try {
      await holder.query("begin");
      await holder.query("select id from sourcing_runs where id = $1 for update", [runId]);
      const ingestion = ingestInboundMessage(store, avery.orgId, mailbox.id, reply(sent, "lock-order-reply"));
      const { rows: [{ pid }] } = await holder.query("select pg_backend_pid() as pid");
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        const { rows } = await getPool().query(
          "select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid]);
        waiting = rows.length > 0;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await expect(holder.query("select id from rfqs where id = $1 for update nowait", [sent.rfq_id])).resolves.toMatchObject({ rowCount: 1 });
      await holder.query("rollback");
      expect(await ingestion).toMatchObject({ correlationStatus: "correlated", replyId: expect.any(String) });
    } finally {
      await holder.query("rollback").catch(() => undefined);
      holder.release();
    }
  });

  it("does not report an old-revision reply as the current revision's reply status", async () => {
    const { sent } = await revisedRfqAwaitingReply("OUTBOX-OLD-REPLY-STATUS");
    const late = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "old-revision-no-bid-status"), receivedAt: new Date(Date.now() + 60_000), bodyText: "No bid.", attachments: [],
    });
    expect(late).toMatchObject({ correlationStatus: "correlated", replyKind: "no_bid", replyId: expect.any(String) });
    const packageId = (await getRfqView(avery, sent.rfq_id)).pkg.id;
    const { comparison } = await previewComparison(avery, packageId);
    expect(comparison!.input.offers.find((o) => o.rfqId === sent.rfq_id)).toMatchObject({ replyStatus: "awaiting", quote: null });
  });

  it("does not hold a current-revision extraction for review because of a later old-revision reply", async () => {
    const { sent, current } = await revisedRfqAwaitingReply("OUTBOX-OLD-REPLY-EXTRACTION");
    const currentAt = new Date(Date.now() + 30_000);
    const late = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "old-revision-later-reply"), receivedAt: new Date(currentAt.getTime() + 60_000),
    });
    const { rows: [evidence] } = await getPool().query(
      `select coalesce(i.body_artifact_id, (select t.artifact_id from inbound_attachments t
                where t.org_id = i.org_id and t.inbound_message_id = i.id limit 1)) as body_artifact_id
         from inbound_messages i where i.org_id = $1 and i.id = $2`, [avery.orgId, late.inboundId]);
    expect(evidence.body_artifact_id).toEqual(expect.any(String));
    const outcome = await withTx(async (tx) => {
      const { rows: [currentReply] } = await tx.query(
        `insert into rfq_replies (org_id, rfq_id, rfq_revision_id, status, stated_replied_at, recorded_by)
         values ($1, $2, $3, 'received', $4, $5) returning id`,
        [avery.orgId, sent.rfq_id, current.id, currentAt, avery.userId],
      );
      return materializeInboundQuote(tx, avery, sent.rfq_id, { id: currentReply.id, rfqRevisionId: current.id },
        { artifactId: evidence.body_artifact_id, sourceRef: "Synthetic current revision email" }, {});
    }).catch((error: unknown) => error);
    expect(outcome).toBe("quote_validation_failed");
  });

  it("does not withdraw the current-revision quote on a late no-bid to the old thread", async () => {
    const { sent, packageId, activeId, lateAt } = await currentQuoteOnRevisedRfq("OUTBOX-LATE-OLD-NO-BID");
    const late = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent, "late-old-no-bid"), receivedAt: lateAt, bodyText: "No bid.", attachments: [],
    });
    expect(late).toMatchObject({ correlationStatus: "correlated", replyKind: "no_bid" });
    expect((await getReplyState(avery, sent.rfq_id)).replies.find((p) => p.id === late.replyId))
      .toMatchObject({ rfqRevisionNo: 1, status: "no_bid" });
    const { comparison } = await previewComparison(avery, packageId);
    const input = comparison!.input;
    const offer = input.offers.find((o) => o.rfqId === sent.rfq_id)!;
    expect(validatePackageOffer(input, offer, new Map()).issues).not.toContain("withdrawn");
    expect(offer)
      .toMatchObject({ replyStatus: "received", quote: { id: activeId, answersCurrentRfqRevision: true } });
  });

  it("serializes approval and takeoff resubmission, returning a conflict to the loser", async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const jobReference = "OUTBOX-RACE-" + attempt;
      const runId = await plan(jobReference);
      const batch = await prepareApprovalBatch(avery, runId);
      const file = electricalTakeoff();
      const changedBytes = attempt % 2 === 0;
      if (changedBytes) file.bytes = Buffer.concat([file.bytes, Buffer.from("\n")]);
      const job = electricalJob({
        jobReference: jobReference.toLowerCase(),
        ...(changedBytes ? {} : { responseDue: "2027-02-21" }),
      });
      const resubmit = () => startSourcingFromTakeoff(store, avery, job, file, { today: FIXTURE_TODAY });
      const approveOriginal = () => approve(runId, batch);
      const operations = attempt % 4 < 2 ? [resubmit, approveOriginal] : [approveOriginal, resubmit];
      const results = await Promise.allSettled(operations.map((operation) => operation()));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((result) => result.status === "rejected");
      expect(loser?.reason).toBeInstanceOf(AppError);
      expect(loser?.reason).toMatchObject({ code: "conflict" });

      const adapter = new SyntheticMailAdapter();
      await drainJobs(definitions(adapter));
      const run = await getSourcingRun(avery, runId);
      if (run.status === "superseded") {
        expect(adapter.sends).toHaveLength(0);
        expect(await messages(runId)).toEqual([]);
      } else {
        expect(run.status).toBe("awaiting_quotes");
        expect(adapter.sends).toHaveLength(batch.items.length);
      }
    }
  });

  it("invalidates the old batch when changed job details supersede the same takeoff", async () => {
    const jobReference = "OUTBOX-REPLAN";
    const adapter = new SyntheticMailAdapter();
    const originalRunId = await plan(jobReference);
    const original = await prepareApprovalBatch(avery, originalRunId);
    const submit = (responseDue: string) => startSourcingFromTakeoff(
      store, avery, electricalJob({ jobReference, responseDue }), electricalTakeoff(), { today: FIXTURE_TODAY },
    );

    const replacement = await submit("2027-02-21");
    expect(replacement).toMatchObject({ replay: false, revisionNo: 2, supersededRunId: originalRunId });
    expect(await getSourcingRun(avery, originalRunId)).toMatchObject({ status: "superseded", supersededBy: replacement.runId });
    const db = getPool();
    const batch = await db.query("select status, invalidated_reason from sourcing_batch_approvals where id = $1", [original.approvalId]);
    expect(batch.rows).toEqual([{ status: "invalidated", invalidated_reason: "run_superseded" }]);
    await expectAppError(approve(originalRunId, original), "conflict");
    await expectAppError(prepareApprovalBatch(avery, originalRunId), "conflict");
    expect(await messages(originalRunId)).toEqual([]);

    // Inject a pending row only inside this transaction to exercise dispatch independently of approval.
    const rollback = new Error("roll back injected outbox row");
    await expect(withTx(async (tx) => {
      const { rows: [stale] } = await tx.query(
        `insert into outbound_messages (org_id,run_id,approval_id,batch_item_id,mailbox_id,rfq_id,rfq_revision_id,
              supplier_id,idempotency_key,recipient_name,recipient_email,subject,body_text,content_sha256,rfq_reference,provider)
         select a.org_id,a.run_id,a.id,i.id,a.mailbox_id,i.rfq_id,i.rfq_revision_id,i.supplier_id,'stale-test-message',
                i.contact_name,i.contact_email,i.subject,i.body_text,i.content_sha256,i.rfq_reference,'synthetic'
           from sourcing_batch_approvals a join sourcing_batch_items i on i.org_id = a.org_id and i.approval_id = a.id
          where a.id = $1 limit 1 returning id`, [original.approvalId],
      );
      await dispatchOutboxJob((step) => step(tx), {
        jobId: stale.id, orgId: avery.orgId, runId: originalRunId, kind: "dispatch_outbox", attempt: 1,
      }, adapter);
      const pending = await tx.query("select status, attempts from outbound_messages where id = $1", [stale.id]);
      expect(pending.rows).toEqual([{ status: "queued", attempts: 0 }]);
      throw rollback;
    })).rejects.toBe(rollback);
    expect(adapter.sends).toHaveLength(0);

    await drainJobs(definitions(adapter));
    const current = await prepareApprovalBatch(avery, replacement.runId);
    expect(current.items.every((item) => item.body_text.includes("21 Feb 2027"))).toBe(true);
    await approve(replacement.runId, current);
    expect((await getSourcingRun(avery, replacement.runId)).status).toBe("dispatching");
    await expectAppError(submit("2027-02-22"), "conflict");
    await drainJobs(definitions(adapter));
    expect(adapter.sends).toHaveLength(current.items.length);
    expect((await getSourcingRun(avery, replacement.runId)).status).toBe("awaiting_quotes");
    await expectAppError(submit("2027-02-22"), "conflict");
  });

  it("sends only approved scope once; retains, correlates and tracks synthetic replies", async () => {
    const runId = await plan("OUTBOX-GOLDEN");
    const adapter = new SyntheticMailAdapter();
    const initial = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    expect(initial.items.length).toBeGreaterThan(3);
    expect((await prepareApprovalBatch(avery, runId)).approvalId).toBe(initial.approvalId);
    await drainJobs(definitions(adapter));
    expect(adapter.sends).toHaveLength(0);
    expect(await messages(runId)).toEqual([]);

    const first = initial.items.find((item) => item.takeoff_line_ids.length > 1)!;
    const current = await prepareApprovalBatch(avery, runId, {
      buyerNote: "Confirm availability before quoting.",
      items: [{ supplierId: first.supplier_id, takeoffLineIds: first.takeoff_line_ids.slice(0, 1) }],
    });
    expect(current.batchVersion).toBe(initial.batchVersion + 1);
    expect(current.batchSha256).not.toBe(initial.batchSha256);
    expect(current.items.find((item) => item.supplier_id === first.supplier_id)?.takeoff_line_ids).toHaveLength(1);
    await expectAppError(approve(runId, initial), "conflict");
    await expectAppError(prepareApprovalBatch(sam, runId), "not_found");
    await expectAppError(approveBatch(jordan, runId, {
      approvalId: current.approvalId, expectedBatchSha256: current.batchSha256, mailboxId: mailbox.id,
    }), "not_found");
    await expectAppError(prepareApprovalBatch(avery, runId, { items: [{ supplierId: first.supplier_id,
      takeoffLineIds: ["44444444-4444-4444-8444-444444444444"] }] }), "validation");

    const approved = await approve(runId, current);
    expect(approved.queuedCount).toBe(current.items.length);
    expect((await messages(runId)).every((message) => message.status === "queued")).toBe(true);
    expect(adapter.sends).toHaveLength(0);
    await expectAppError(approve(runId, current), "conflict");
    await expect(getPool().query("update sourcing_batch_items set subject = 'changed' where approval_id = $1", [current.approvalId]))
      .rejects.toMatchObject({ code: "P0001" });

    expect(await drainJobs(definitions(adapter), { workerId: "first-worker" })).toMatchObject({ succeeded: 1, failed: 0 });
    const sent = await messages(runId);
    expect(sent.map((message) => [message.status, message.attempts])).toEqual(current.items.map(() => ["provider_accepted", 1]));
    const payloads = (requests: typeof adapter.sends) => requests.map(({ recipientName, recipientEmail, subject, bodyText, rfqReference }) =>
      ({ recipientName, recipientEmail, subject, bodyText, rfqReference })).sort((a, b) => a.rfqReference.localeCompare(b.rfqReference));
    const expectedPayloads = current.items.map((item) => ({
      recipientName: item.contact_name, recipientEmail: item.contact_email, subject: item.subject, bodyText: item.body_text, rfqReference: item.rfq_reference,
    })).sort((a, b) => a.rfqReference.localeCompare(b.rfqReference));
    expect(payloads(adapter.sends)).toEqual(expectedPayloads);
    for (const item of current.items) {
      const lines = await getPool().query("select takeoff_line_id from rfq_lines where rfq_revision_id = $1 order by position", [item.rfq_revision_id]);
      expect(lines.rows.map((line) => line.takeoff_line_id)).toEqual(item.takeoff_line_ids);
    }
    const view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("awaiting_quotes");
    expect(await listRfqs(avery, view.packageId)).toEqual(current.items.map(() => expect.objectContaining({
      outboundStatus: "provider_accepted", sent: expect.objectContaining({ source: "provider" }),
    })));
    const restarted = new SyntheticMailAdapter();
    await drainJobs(definitions(restarted), { workerId: "restarted-worker" });
    expect(restarted.sends).toEqual([]);
    expect(payloads([...adapter.sends, ...restarted.sends])).toEqual(expectedPayloads);

    const incoming = {
      ...reply(sent[0], "golden-reply"),
      bodyText: "Unable to quote the 4/0 aluminum feeder; pricing for everything else is attached.",
    };
    adapter.pushInbound(mailbox, incoming);
    const results = await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
    expect(results).toHaveLength(1);
    const result = results[0]!;
    expect(result).toMatchObject({ replay: false, correlationStatus: "correlated", replyKind: "quote_received" });
    await expectAppError(ingestInboundMessage(store, sam.orgId, mailbox.id, incoming), "not_found");
    expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, { ...incoming, bodyText: "Do not overwrite" }))
      .toMatchObject({ replay: true, inboundId: result.inboundId, replyId: result.replyId });
    const evidence = await getPool().query(
      `select i.body_artifact_id, i.body_text, a.artifact_id, a.filename
         from inbound_messages i join inbound_attachments a on a.org_id = i.org_id and a.inbound_message_id = i.id
        where i.id = $1`,
      [result.inboundId],
    );
    const evidenceRow = evidence.rows[0];
    expect(evidenceRow).toMatchObject({ body_artifact_id: null, body_text: incoming.bodyText });
    expect((await getArtifact(store, avery, evidenceRow.artifact_id)).bytes).toEqual(incoming.attachments![0]!.bytes);
    await expectAppError(getArtifact(store, sam, evidenceRow.artifact_id), "not_found");
    await expectAppError(getArtifact(store, jordan, evidenceRow.artifact_id), "not_found");

    const mismatched = [
      { ...incoming, providerMessageId: "wrong-sender", senderEmail: "unknown@different.example" },
      { ...incoming, providerMessageId: "wrong-thread", providerThreadId: sent[1].provider_thread_id },
      { ...incoming, providerMessageId: "unknown", providerThreadId: undefined, inReplyTo: undefined, subject: "Unknown", bodyText: "" },
    ];
    for (const [index, raw] of mismatched.entries()) {
      expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, raw)).toMatchObject({
        correlationStatus: "quarantined", replyId: null,
        quarantineReason: ["sender_mismatch", "conflicting_conversation_identifiers", "unknown_conversation"][index],
      });
    }
    const noBid = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...reply(sent[1], "no-bid"), bodyText: "No bid", attachments: [],
    });
    expect(noBid.replyKind).toBe("no_bid");
    expect(await getReplyState(avery, sent[1].rfq_id)).toMatchObject({ sentRevisionNo: 1, status: "no_bid" });

    const deadline = await evaluateRunDeadline(avery.orgId, runId, new Date("2027-02-21T00:00:00Z"));
    expect(deadline.overdueRfqIds).toHaveLength(sent.length - 2);
    expect(await evaluateRunDeadline(avery.orgId, runId, new Date("2027-02-21T00:00:00Z"))).toEqual({ overdueRfqIds: [] });
    const revised = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
      ...incoming, providerMessageId: "revised-late", receivedAt: new Date("2027-02-22T00:00:00Z"), bodyText: "Revised total: USD 700",
    });
    expect(revised).toMatchObject({ replyKind: "quote_received", replay: false });
    expect(revised.replyId).not.toBe(result.replyId);
    expect((await getPool().query("select body_text from inbound_messages where id = $1", [result.inboundId])).rows[0].body_text)
      .toBe(incoming.bodyText);
    const { rows: tracking } = await getPool().query(
      "select status, reply_count, latest_reply_id from sourcing_rfq_tracking where run_id = $1 and rfq_id = $2",
      [runId, sent[0].rfq_id],
    );
    expect(tracking[0]).toEqual({ status: "needs_review", reply_count: 2, latest_reply_id: revised.replyId });
    expect((await messages(runId)).slice(0, 2).map((message) => message.status)).toEqual(["replied", "replied"]);
    const dsn = { ...reply(sent[2], "delivery-bounce"), senderEmail: "mailer-daemon@mx.round1a.example",
      bodyText: "Delivery failed", attachments: [] };
    expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, { ...dsn, providerMessageId: "not-a-dsn" }))
      .toMatchObject({ correlationStatus: "quarantined", quarantineReason: "sender_mismatch" });
    expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, { ...dsn, providerMessageId: "unmatched-dsn",
      envelopeKind: "bounce", providerThreadId: "unknown", inReplyTo: undefined, subject: "Delivery failed" }))
      .toMatchObject({ correlationStatus: "quarantined", quarantineReason: "unknown_conversation" });
    const bounce = await ingestInboundMessage(store, avery.orgId, mailbox.id, { ...dsn, envelopeKind: "bounce" });
    expect(bounce).toMatchObject({ correlationStatus: "correlated", replyKind: "bounce" });
    expect((await messages(runId))[2]?.status).toBe("bounced");
    expect((await getSourcingRun(avery, runId)).exceptions).toContainEqual(
      expect.objectContaining({ kind: "outbound_bounced", severity: "warning" }),
    );
  });

  it("keeps accepted RFQs reachable after renaming the mailbox, but not after changing its address", async () => {
    const runId = await plan("OUTBOX-RENAMED-MAILBOX-REPLY");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [sent] = await messages(runId);
    expect(sent.status).toBe("provider_accepted");
    try {
      await configureSourcingMailbox(avery, { ...config, id: mailbox.id, displayName: "Renamed purchasing mailbox" });
      expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, {
        ...reply(sent, "reply-after-mailbox-rename"), recipientEmail: " " + mailbox.address.toUpperCase() + " ",
      })).toMatchObject({ correlationStatus: "correlated", replyId: expect.any(String) });
      const changed = await configureSourcingMailbox(avery, { ...config, id: mailbox.id, address: "new-address@round1a.example" });
      expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, {
        ...reply(sent, "reply-after-mailbox-address-change"), recipientEmail: changed.address,
      })).toMatchObject({ correlationStatus: "quarantined", quarantineReason: "mailbox_changed", replyId: null });
    } finally {
      await configureSourcingMailbox(avery, { ...config, id: mailbox.id });
    }
  });

  it("accepts supplier follow-ups to a correlated parent only in the same RFQ thread", async () => {
    const runId = await plan("OUTBOX-SUPPLIER-FOLLOWUP");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [first, second] = await messages(runId);
    const parent = reply(first, "supplier-first-reply");
    const initial = await ingestInboundMessage(store, avery.orgId, mailbox.id, parent);
    expect(initial).toMatchObject({ correlationStatus: "correlated", replyId: expect.any(String) });
    const followup = {
      ...reply(first, "supplier-followup"), inReplyTo: "<" + parent.providerMessageId + ">",
      bodyText: "Revised total: USD 475", receivedAt: new Date("2027-02-19T12:00:00Z"),
    };
    const result = await ingestInboundMessage(store, avery.orgId, mailbox.id, followup);
    expect(result).toMatchObject({ correlationStatus: "correlated", replyKind: "quote_received", replyId: expect.any(String) });
    expect(result.replyId).not.toBe(initial.replyId);

    for (const invalidParent of [
      { ...followup, providerMessageId: "unknown-parent", inReplyTo: "<not-seen>" },
      { ...followup, providerMessageId: "no-thread", providerThreadId: undefined },
      { ...reply(second, "wrong-thread-parent"), inReplyTo: followup.inReplyTo },
    ]) {
      expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, invalidParent))
        .toMatchObject({ correlationStatus: "quarantined", quarantineReason: "conflicting_conversation_identifiers", replyId: null });
    }
  });

  it("records a mailer-daemon bounce linked by the original message ID or provider thread", async () => {
    const runId = await plan("OUTBOX-LINKED-DSN");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const sent = (await messages(runId)).slice(0, 2);
    expect(sent).toHaveLength(2);
    const quote = await ingestInboundMessage(store, avery.orgId, mailbox.id, reply(sent[0], "quote-before-dsn"));
    expect(quote.replyId).toEqual(expect.any(String));
    for (const [index, message] of sent.entries()) {
      const result = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
        ...reply(message, "linked-dsn-" + index),
        envelopeKind: "bounce", senderEmail: "mailer-daemon@mx.round1a.example",
        providerThreadId: index === 0 ? undefined : message.provider_thread_id,
        inReplyTo: index === 1 ? undefined : "<" + message.provider_message_id + ">",
        subject: "Delivery failed", bodyText: "", attachments: [], receivedAt: new Date("2027-02-19T12:00:00Z"),
      });
      expect(result).toMatchObject({ correlationStatus: "correlated", replyKind: "bounce", replyId: null });
      const { rows: [tracking] } = await getPool().query(
        `select status, latest_inbound_id, latest_reply_id, reply_count
           from sourcing_rfq_tracking where org_id = $1 and run_id = $2 and rfq_id = $3`,
        [avery.orgId, runId, message.rfq_id],
      );
      expect(tracking).toEqual({
        status: "bounced", latest_inbound_id: result.inboundId,
        latest_reply_id: index === 0 ? quote.replyId : null, reply_count: index === 0 ? 1 : 0,
      });
    }
    expect((await getReplyState(avery, sent[0].rfq_id)).replies).toMatchObject([{ id: quote.replyId, status: "received" }]);
    expect((await getReplyState(avery, sent[1].rfq_id)).replies).toEqual([]);
    expect((await messages(runId)).slice(0, 2).map((message) => message.status)).toEqual(["bounced", "bounced"]);
    expect((await getSourcingRun(avery, runId)).exceptions).toContainEqual(
      expect.objectContaining({ kind: "outbound_bounced", severity: "warning" }),
    );
  });

  it("retains a late superseded-revision reply without suppressing the current reviewed quote", async () => {
    const runId = await plan("OUTBOX-SUPERSEDED-RFQ-REPLY");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [old] = await messages(runId);
    await startRfqRevision(avery, old.rfq_id);
    const expected = async () => {
      const { revision } = await getRfqView(avery, old.rfq_id);
      return { revisionNo: revision.revisionNo, version: revision.lockVersion };
    };
    await finaliseRfq(avery, old.rfq_id, await expected());
    await attestSent(avery, old.rfq_id, await expected(), { sentAt: new Date(), confirmed: true });
    const { quoteId } = await recordReply(store, avery, old.rfq_id, {
      status: "received", repliedAt: new Date(),
      evidence: { sourceKind: "human_entry", sourceRef: "Synthetic current revision quote" },
    });
    const quote = await getQuoteView(avery, quoteId!);
    const version = async () => (await getQuoteView(avery, quote.id)).lockVersion;
    await saveQuoteRevision(avery, quote.id, await version(), {
      currency: "USD", validUntil: "2099-01-31", taxBasis: "exclusive",
      freightStatus: "not_applicable", taxStatus: "not_applicable",
      feesStatus: "not_applicable", discountStatus: "not_applicable",
      leadTimeDays: "14", leadTimeTrigger: "after_order", leadTimeSource: "terms",
      lines: quote.requested.map((line) => ({
        description: line.description, quantity: line.quantity, unit: line.unit, unitPrice: "25",
        matchStatus: "matched", rfqLineId: line.id, sourceRef: "Synthetic reviewed quote",
      })),
    });
    await submitQuoteForReview(avery, quote.id, await version());
    await reviewQuote(avery, quote.id, await version(), { confirmed: true, discrepanciesAcknowledged: true });
    const offer = async () => (await previewComparison(avery, quote.pkg.id)).comparison!.result.offers
      .find((row) => row.rfqId === old.rfq_id);
    const before = await offer();
    expect(before).toMatchObject({ coveredSubtotal: expect.any(String) });
    expect(before?.reasons).not.toContain("The supplier's latest reply is no bid, after this quote.");
    const tracking = async () => (await getPool().query(
      "select * from sourcing_rfq_tracking where org_id = $1 and run_id = $2 and rfq_id = $3",
      [avery.orgId, runId, old.rfq_id],
    )).rows[0];
    const trackingBefore = await tracking();

    const raw = { ...reply(old, "late-old-revision-no-bid"), bodyText: "No bid", attachments: [], receivedAt: new Date(Date.now() + 60_000) };
    const result = await ingestInboundMessage(store, avery.orgId, mailbox.id, raw);
    expect(result).toMatchObject({ correlationStatus: "correlated", replyKind: "no_bid", replyId: expect.any(String) });
    const { rows: [evidence] } = await getPool().query(
      "select body_artifact_id, correlated_rfq_revision_id, rfq_reply_id from inbound_messages where org_id = $1 and id = $2",
      [avery.orgId, result.inboundId],
    );
    expect(evidence).toMatchObject({ correlated_rfq_revision_id: old.rfq_revision_id, rfq_reply_id: result.replyId });
    expect((await getArtifact(store, avery, evidence.body_artifact_id)).bytes.toString()).toBe(raw.bodyText);
    expect(await tracking()).toEqual(trackingBefore);
    expect(await offer()).toEqual(before);
    expect(await ingestInboundMessage(store, avery.orgId, mailbox.id, raw)).toEqual({ ...result, replay: true });

    const withAttachment = reply(old, "late-old-revision-with-attachment");
    const attached = await ingestInboundMessage(store, avery.orgId, mailbox.id, withAttachment);
    expect(attached).toMatchObject({ correlationStatus: "correlated", replyKind: "quote_received", replyId: expect.any(String) });
    const { rows: [attachment] } = await getPool().query(
      "select artifact_id from inbound_attachments where org_id = $1 and inbound_message_id = $2",
      [avery.orgId, attached.inboundId],
    );
    expect((await getArtifact(store, avery, attachment.artifact_id)).bytes).toEqual(withAttachment.attachments?.[0]?.bytes);
  });

  it("quarantines an over-limit attachment without blocking a subsequent valid reply on either poll", async () => {
    const runId = await plan("OUTBOX-OVERSIZE-THEN-VALID");
    const adapter = new SyntheticMailAdapter();
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(adapter));
    const [first, second] = await messages(runId);
    expect(first.supplier_id).not.toBe(second.supplier_id);
    const bytes = Buffer.alloc(10 * 1024 * 1024 + 1);
    const oversized = {
      ...reply(first, "oversize-inbound"), bodyText: "Quote attached.",
      attachments: [{ filename: "large-quote.pdf", contentType: "application/pdf", bytes }],
    };
    const valid = {
      ...reply(second, "valid-after-oversize"), bodyText: "Quote: SYN-23\nUnit price: USD 25\nTotal: USD 225",
      attachments: [],
    };
    expect(await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id)).toEqual([]);
    adapter.pushInbound(mailbox, oversized);
    adapter.pushInbound(mailbox, valid);

    const firstPoll = await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
    expect(firstPoll).toMatchObject([
      { replay: false, correlationStatus: "quarantined", quarantineReason: "attachment_too_large", replyId: null },
      { replay: false, correlationStatus: "correlated", replyKind: "quote_received", replyId: expect.any(String) },
    ]);
    const secondPoll = await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
    expect(secondPoll).toEqual(firstPoll.map((result) => ({ ...result, replay: true })));

    const db = getPool();
    const { rows: [evidence] } = await db.query(
      `select i.body_artifact_id, count(a.id)::int as attachment_count
         from inbound_messages i left join inbound_attachments a on a.org_id = i.org_id and a.inbound_message_id = i.id
        where i.id = $1 group by i.id`,
      [firstPoll[0]!.inboundId],
    );
    expect(evidence.attachment_count).toBe(0);
    expect((await getArtifact(store, avery, evidence.body_artifact_id)).bytes.toString()).toBe(oversized.bodyText);
    expect((await getReplyState(avery, first.rfq_id)).replies).toEqual([]);
    expect((await getReplyState(avery, second.rfq_id)).replies).toMatchObject([
      { id: firstPoll[1]!.replyId, status: "received" },
    ]);
    expect((await getSourcingRun(avery, runId)).exceptions.filter((entry) => entry.kind === "inbound_quarantined"))
      .toHaveLength(1);
  });

  const atBodyBoundary = "a".repeat(10 * 1024 * 1024 - 1);
  const malformedReplies: Record<string, Partial<RawInboundMessage>> = {
    "empty-filename": { attachments: [{ filename: "", contentType: "application/pdf", bytes: Buffer.from("%PDF-1.7") }] },
    "large-headers": { rawHeaders: { "X-Pad": "é".repeat(33 * 1024) } },
    "empty-sender": { senderEmail: "" },
    "invalid-date": { receivedAt: new Date("not-a-date") },
    "long-subject": { subject: "S".repeat(1001) },
    "blank-provider-id": { providerMessageId: "   " },
    "missing-provider-id": { providerMessageId: undefined },
    "postgres-incompatible-header": { rawHeaders: { "X-Value": "a\u0000b" } },
    "invalid-attachment-shape": { attachments: [{ filename: "quote.pdf", contentType: "application/pdf", bytes: undefined as unknown as Buffer }] },
    "over-limit-body": { bodyText: atBodyBoundary + "é" },
  };

  it.each(Object.entries(malformedReplies))("isolates a malformed reply (%s) across two mailbox polls", async (name, changes) => {
    const runId = await plan("OUTBOX-MALFORMED-" + name);
    const adapter = new SyntheticMailAdapter();
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(adapter));
    const [first, second] = await messages(runId);
    expect(first.supplier_id).not.toBe(second.supplier_id);
    const malformed = { ...reply(first, "malformed-" + name), ...changes };
    adapter.pushInbound(mailbox, malformed);
    adapter.pushInbound(mailbox, {
      ...reply(second, "valid-after-" + name), bodyText: "Unit price: USD 25\nTotal: USD 225", attachments: [],
    });

    const firstPoll = await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
    expect(firstPoll).toMatchObject([
      { replay: false, correlationStatus: "quarantined", quarantineReason: "invalid_inbound_message", replyId: null },
      { replay: false, correlationStatus: "correlated", replyKind: "quote_received", replyId: expect.any(String) },
    ]);
    expect(await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id))
      .toEqual(firstPoll.map((result) => ({ ...result, replay: true })));
    const { rows: [quarantine] } = await getPool().query(
      `select i.provider_message_id, i.raw_payload_sha256, i.raw_headers, i.subject, i.body_artifact_id,
              (select count(*)::int from inbound_attachments a where a.inbound_message_id = i.id) as attachments,
              (select count(*)::int from sourcing_run_exceptions e where e.inbound_message_id = i.id) as exceptions
         from inbound_messages i where i.org_id = $1 and i.id = $2`,
      [avery.orgId, firstPoll[0]!.inboundId],
    );
    expect(quarantine).toMatchObject({
      provider_message_id: malformed.providerMessageId?.trim() || "malformed:" + quarantine.raw_payload_sha256,
      raw_headers: {}, attachments: name === "invalid-attachment-shape" ? 0 : 1, exceptions: 1,
    });
    expect(quarantine.subject.length).toBeLessThanOrEqual(1000);
    if (name === "over-limit-body") {
      const { bytes } = await getArtifact(store, avery, quarantine.body_artifact_id);
      expect(bytes.length).toBe(atBodyBoundary.length);
      expect(bytes.toString()).toBe(atBodyBoundary);
    }
    expect((await getReplyState(avery, first.rfq_id)).replies).toEqual([]);
    expect((await getReplyState(avery, second.rfq_id)).replies).toMatchObject([{ id: firstPoll[1]!.replyId, status: "received" }]);
  });

  it.each([
    ["inline PDF with no filename", "", false, "invalid_inbound_message"],
    ["unnamed inline PDF beside an over-limit part", "", true, "invalid_inbound_message"],
    ["named inline PDF beside an over-limit part", "quote.pdf", true, "attachment_too_large"],
  ])(
    "keeps the original body and %s as private evidence on quarantine", async (scenario, filename, overLimit, quarantineReason) => {
      const runId = await plan("OUTBOX-QUARANTINE-EVIDENCE-" + scenario);
      const adapter = new SyntheticMailAdapter();
      await approve(runId, await prepareApprovalBatch(avery, runId));
      await drainJobs(definitions(adapter));
      const [first] = await messages(runId);
      const bodyText = "Quote: SYN-1\nUnit price: USD 25\nTotal: USD 225";
      const pdf = Buffer.from("%PDF-1.7 synthetic inline quote");
      const parts = [{ filename, contentType: "application/pdf", bytes: pdf }];
      if (overLimit) {
        parts.push({ filename: "too-large.pdf", contentType: "application/pdf", bytes: Buffer.alloc(10 * 1024 * 1024 + 1) });
      }
      const incoming = { ...reply(first, "quarantine-evidence-" + scenario), bodyText, attachments: parts };
      adapter.pushInbound(mailbox, incoming);
      const firstPoll = await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id);
      expect(firstPoll).toMatchObject([
        { replay: false, correlationStatus: "quarantined", quarantineReason, replyId: null },
      ]);
      const { rows } = await getPool().query(
        `select i.body_text, i.body_artifact_id, a.artifact_id, a.filename, a.content_type
           from inbound_messages i join inbound_attachments a
             on a.org_id = i.org_id and a.inbound_message_id = i.id
          where i.org_id = $1 and i.id = $2`,
        [avery.orgId, firstPoll[0]!.inboundId],
      );
      const retainedFilename = filename || "attachment-1.pdf";
      expect(rows).toMatchObject([{ body_text: bodyText, filename: retainedFilename, content_type: "application/pdf" }]);
      const [evidence] = rows;
      expect(await getArtifact(store, avery, evidence.body_artifact_id))
        .toMatchObject({ bytes: Buffer.from(bodyText), meta: { kind: "inbound_email" } });
      expect(await getArtifact(store, avery, evidence.artifact_id))
        .toMatchObject({ bytes: pdf, meta: { originalFilename: retainedFilename, kind: "inbound_attachment" } });
      await expectAppError(getArtifact(store, sam, evidence.body_artifact_id), "not_found");
      await expectAppError(getArtifact(store, jordan, evidence.artifact_id), "not_found");
      expect((await getReplyState(avery, first.rfq_id)).replies).toEqual([]);
      expect(await pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id))
        .toEqual(firstPoll.map((result) => ({ ...result, replay: true })));
    },
  );

  it("retries a valid reply after a transient processing failure without blocking later replies", async () => {
    const runId = await plan("OUTBOX-POLL-PROCESSING-FAILURE");
    const adapter = new SyntheticMailAdapter();
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(adapter));
    const [first, second] = await messages(runId);
    const incoming = {
      ...reply(first, "processing-failed"), bodyText: "Quote: SYN-9\nUnit price: USD 31\nTotal: USD 279", attachments: [],
    };
    adapter.pushInbound(mailbox, incoming);
    adapter.pushInbound(mailbox, {
      ...reply(second, "valid-after-processing-failure"), bodyText: "Total: USD 225", attachments: [],
    });
    let unavailable = true;
    const flakyStore = {
      kind: store.kind,
      get: store.get.bind(store),
      put: async (key: string, bytes: Buffer) => {
        if (unavailable && bytes.toString() === incoming.bodyText) throw new Error("Storage write failed");
        await store.put(key, bytes);
      },
    };
    const firstPoll = await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id);
    expect(firstPoll).toMatchObject([
      { correlationStatus: "failed", inboundId: null, quarantineReason: "inbound_processing_failed" },
      { correlationStatus: "correlated", replay: false },
    ]);
    const { rows } = await getPool().query(
      "select id from inbound_messages where org_id = $1 and mailbox_id = $2 and provider_message_id = $3",
      [avery.orgId, mailbox.id, incoming.providerMessageId],
    );
    expect(rows).toEqual([]);
    expect((await getReplyState(avery, first.rfq_id)).replies).toEqual([]);
    expect((await getReplyState(avery, second.rfq_id)).replies)
      .toMatchObject([{ id: firstPoll[1]!.replyId, status: "received" }]);
    unavailable = false;
    const secondPoll = await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id);
    expect(secondPoll).toMatchObject([
      { correlationStatus: "correlated", quarantineReason: null, replay: false, replyKind: "quote_received", replyId: expect.any(String) },
      { ...firstPoll[1], replay: true },
    ]);
    expect(await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id))
      .toEqual(secondPoll.map((result) => ({ ...result, replay: true })));
    expect((await getReplyState(avery, first.rfq_id)).replies)
      .toMatchObject([{ id: secondPoll[0]!.replyId, status: "received" }]);
  });

  it("surfaces persistent inbound failures once and clears them after a successful retry", async () => {
    const runId = await plan("OUTBOX-PERSISTENT-INBOUND-FAILURE");
    const adapter = new SyntheticMailAdapter();
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(adapter));
    const [first, second] = await messages(runId);
    expect(first.supplier_id).not.toBe(second.supplier_id);
    const incoming = { ...reply(first, "blocked-reply"), bodyText: "Total: USD 225", attachments: [] };
    const unmatched = { ...incoming, providerMessageId: "unmatched-blocked-reply", senderEmail: "other@unmatched.example" };
    const good = { ...reply(second, "unblocked-reply"), bodyText: "Total: USD 325", attachments: [] };
    for (const message of [incoming, unmatched, good]) adapter.pushInbound(mailbox, message);

    let storageCode: string | null = "EIO";
    const flakyStore = {
      kind: store.kind,
      get: store.get.bind(store),
      put: async (key: string, bytes: Buffer) => {
        if (storageCode && bytes.toString() === incoming.bodyText) {
          throw Object.assign(new Error("Storage write error detail must remain private"), { code: storageCode });
        }
        await store.put(key, bytes);
      },
    };
    const db = getPool();
    const scope = [avery.orgId, mailbox.id, [incoming.providerMessageId, unmatched.providerMessageId]];
    const activeFailures = async () => (await db.query(
      `select * from inbound_delivery_failures where org_id = $1 and mailbox_id = $2
         and provider_message_id = any($3) order by provider_message_id`, scope,
    )).rows;
    const storedWarnings = async () => (await db.query(
      "select detail from sourcing_run_exceptions where org_id = $1 and run_id = $2 and kind = 'inbound_processing_failed'",
      [avery.orgId, runId],
    )).rows;
    const storedUnscopedAudits = async (failureId: string) => (await db.query(
      `select metadata from audit_events
        where org_id = $1 and entity_id = $2 and event_type = 'sourcing.inbound_processing_failed'`,
      [avery.orgId, failureId],
    )).rows;

    let firstFailureAt: Date | undefined;
    let firstWarningAt: Date | undefined;
    for (let attempt = 1; attempt <= 4; attempt++) {
      if (attempt === 4) storageCode = "ENOSPC";
      const results = await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id);
      expect(results).toMatchObject([
        { correlationStatus: "failed", inboundId: null },
        { correlationStatus: "failed", inboundId: null },
        { correlationStatus: "correlated", replay: attempt !== 1, replyKind: "quote_received" },
      ]);
      const failures = await activeFailures();
      expect(failures).toMatchObject([
        { attempts: attempt, last_error: `Inbound processing error (${storageCode})`, correlated_run_id: runId, correlated_rfq_id: first.rfq_id },
        { attempts: attempt, correlated_run_id: null, correlated_rfq_id: null },
      ]);
      const [targeted, unscoped] = failures;
      firstFailureAt ??= targeted.first_failed_at;
      expect(targeted.first_failed_at).toEqual(firstFailureAt);
      expect(targeted.last_failed_at.getTime()).toBeGreaterThanOrEqual(firstFailureAt!.getTime());
      if (attempt >= 3) firstWarningAt ??= targeted.exception_recorded_at;
      expect(targeted.exception_recorded_at).toEqual(firstWarningAt ?? null);
      expect(await storedWarnings()).toEqual(attempt < 3 ? [] : [
        { detail: { failureId: targeted.id, mailboxId: mailbox.id, rfqId: first.rfq_id } },
      ]);
      expect(await storedUnscopedAudits(unscoped.id)).toEqual(attempt < 3 ? [] : [
        { metadata: { mailboxId: mailbox.id, attempts: 3 } },
      ]);
    }
    expect((await getSourcingRun(avery, runId)).exceptions.filter((entry) => entry.kind === "inbound_processing_failed")).toHaveLength(1);
    const { rows: beforeRecovery } = await db.query(
      "select id from inbound_messages where org_id = $1 and mailbox_id = $2 and provider_message_id = any($3)", scope,
    );
    expect(beforeRecovery).toEqual([]);
    expect((await getReplyState(avery, first.rfq_id)).replies).toEqual([]);
    expect((await getReplyState(avery, second.rfq_id)).replies).toHaveLength(1);

    storageCode = null;
    const recovered = await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id);
    expect(recovered).toMatchObject([
      { correlationStatus: "correlated", replay: false, replyKind: "quote_received" },
      { correlationStatus: "quarantined", replay: false, quarantineReason: "sender_mismatch" },
      { correlationStatus: "correlated", replay: true },
    ]);
    expect(await activeFailures()).toEqual([]);
    expect(await storedWarnings()).toHaveLength(1);
    expect((await getSourcingRun(avery, runId)).exceptions.filter((entry) => entry.kind === "inbound_processing_failed")).toEqual([]);
    expect((await getReplyState(avery, first.rfq_id)).replies).toMatchObject([{ id: recovered[0]!.replyId, status: "received" }]);
    expect(await pollSourcingMailbox(flakyStore, adapter, avery.orgId, mailbox.id))
      .toEqual(recovered.map((result) => ({ ...result, replay: true })));
  });

  it("quarantines reference-only bounces without changing outbound status or raising bounce warnings", async () => {
    const runId = await plan("OUTBOX-REF-ONLY-DSN");
    await approve(runId, await prepareApprovalBatch(avery, runId));
    await drainJobs(definitions(new SyntheticMailAdapter()));
    const [message] = await messages(runId);
    expect(message.status).toBe("provider_accepted");
    const senders = [
      "mailer-daemon@evil.example", "postmaster@evil.example", "<>",
      "anyone@" + message.recipient_email.split("@")[1], message.recipient_email,
    ];
    for (const [index, senderEmail] of senders.entries()) {
      const result = await ingestInboundMessage(store, avery.orgId, mailbox.id, {
        ...reply(message, "reference-only-dsn-" + index),
        envelopeKind: "bounce", senderEmail, providerThreadId: undefined, inReplyTo: undefined,
        subject: "Undeliverable: Request for quote " + message.rfq_reference, bodyText: "Delivery failed", attachments: [],
      });
      expect(result).toMatchObject({ correlationStatus: "quarantined", replyId: null });
    }
    expect((await messages(runId))[0]?.status).toBe("provider_accepted");
    expect((await getSourcingRun(avery, runId)).exceptions).not.toContainEqual(
      expect.objectContaining({ kind: "outbound_bounced" }),
    );
  });

  it("continues other sends after bounce, failure and ambiguous interruption without retrying uncertainty", async () => {
    const runId = await plan("OUTBOX-FAILURES");
    const batch = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    const { jobId } = await approve(runId, batch);
    const [interrupted, bounced, failed, uncertain] = await messages(runId);
    await getPool().query("update outbound_messages set status = 'sending', attempts = 1 where id = $1", [interrupted.id]);
    await getPool().query(
      `update workflow_jobs set status = 'running', attempts = 1, locked_by = 'interrupted',
         locked_until = now() - interval '1 second' where id = $1`, [jobId],
    );
    const adapter = new SyntheticMailAdapter({ byMessage: {
      [bounced.idempotency_key]: "bounced", [failed.idempotency_key]: "failed", [uncertain.idempotency_key]: "uncertain",
    } });
    await drainJobs(definitions(adapter), { workerId: "takeover" });
    expect(adapter.sends.map((send) => send.idempotencyKey)).not.toContain(interrupted.idempotency_key);
    expect((await messages(runId)).slice(0, 4).map((row) => [row.status, row.attempts]))
      .toEqual([["uncertain", 1], ["bounced", 1], ["failed", 1], ["uncertain", 1]]);
    const view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("awaiting_quotes");
    for (const kind of ["outbound_uncertain", "outbound_bounced", "outbound_failed"]) {
      expect(view.exceptions).toContainEqual(expect.objectContaining({ kind, lotId: expect.any(String) }));
    }
    const restarted = new SyntheticMailAdapter();
    await drainJobs(definitions(restarted), { workerId: "final-worker" });
    expect(restarted.sends).toHaveLength(0);
  });

  it("blocks an entire dispatch if the authorized mailbox is disabled before the worker runs", async () => {
    const runId = await plan("OUTBOX-REVOKED");
    const batch = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    await approve(runId, batch);
    const adapter = new SyntheticMailAdapter();
    await configureSourcingMailbox(avery, { ...config, id: mailbox.id, enabled: false });
    try {
      await drainJobs(definitions(adapter));
      expect(adapter.sends).toHaveLength(0);
      expect((await messages(runId)).every((message) => message.status === "failed")).toBe(true);
      expect((await getSourcingRun(avery, runId)).status).toBe("blocked");
      await expectAppError(pollSourcingMailbox(store, adapter, avery.orgId, mailbox.id), "conflict");
    } finally {
      await configureSourcingMailbox(avery, { ...config, id: mailbox.id });
    }
  });
});
