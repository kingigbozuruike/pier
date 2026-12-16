import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { previewComparison } from "../../src/server/comparison/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { getQuoteView, recordReply, reviewQuote, saveQuoteRevision, submitQuoteForReview } from "../../src/server/quotes/service";
import { attestSent, finaliseRfq, getRfqView, startRfqRevision } from "../../src/server/rfqs/service";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { ingestInboundMessage } from "../../src/server/sourcing/ingestion";
import { createDispatchOutboxJob } from "../../src/server/sourcing/outbox";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getObjectStore } from "../../src/server/storage/object-store";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalDirectory, electricalJob, electricalTakeoff, FIXTURE_TODAY } from "../fixtures/sourcing/harness";
import { avery } from "../integration/helpers";

loadLocalEnv();

async function revisedRfq() {
  const key = randomUUID();
  const store = getObjectStore();
  const mailbox = await configureSourcingMailbox(avery, { address: `revision-${key}@round1a.example`, displayName: "Synthetic revision test", enabled: true });
  await importSupplierDirectory(avery, electricalDirectory());
  const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: `RFQ-${key}` }), electricalTakeoff(), { today: FIXTURE_TODAY });
  await drainJobs(JOB_DEFINITIONS);
  const batch = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
  await approveBatch(avery, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id, acknowledgedWarningIds: batch.coverageWarningIds });
  await drainJobs({ ...JOB_DEFINITIONS, dispatch_outbox: createDispatchOutboxJob(new SyntheticMailAdapter()) });
  const { rows: [sent] } = await getPool().query(
    "select * from outbound_messages where org_id = $1 and run_id = $2 order by recipient_email limit 1", [avery.orgId, runId],
  );
  const rfqId: string = sent.rfq_id;
  await startRfqRevision(avery, rfqId);
  const expected = async () => {
    const { revision } = await getRfqView(avery, rfqId);
    return { revisionNo: revision.revisionNo, version: revision.lockVersion };
  };
  await finaliseRfq(avery, rfqId, await expected());
  const sentAt = new Date();
  await attestSent(avery, rfqId, await expected(), { sentAt, confirmed: true });
  const { pkg } = await getRfqView(avery, rfqId);
  const overview = `/projects/${pkg.project.id}/packages/${pkg.id}`;
  const rfq = `${overview}/rfqs/${rfqId}`;
  return {
    overview, rfq, rfqId, packageId: pkg.id, sentAt,
    oldReply: (text: string, bounce = false, offset = 1000) => ingestInboundMessage(store, avery.orgId, mailbox.id, {
      providerMessageId: `${key}-${offset}`, providerThreadId: sent.provider_thread_id, inReplyTo: sent.provider_message_id,
      senderEmail: bounce ? "<>" : sent.recipient_email, recipientEmail: mailbox.address, subject: `Re: ${sent.subject}`,
      bodyText: text, receivedAt: new Date(sentAt.getTime() + offset), ...(bounce && { envelopeKind: "bounce" }),
    }),
  };
}

async function expectReplyBadges(page: Page, fixture: Awaited<ReturnType<typeof revisedRfq>>, label: string, variant = "") {
  const evidence = process.env.PIER_REVISION_SCREENSHOTS;
  const phase = process.env.PIER_REVISION_SCREENSHOT_PHASE;
  const screenshot = (surface: string) => `${evidence}/${test.info().titlePath.join("-")}${variant}-${phase}-${surface}.png`;
  await page.goto(fixture.overview);
  const row = page.locator(`a[href="${fixture.rfq}"]`);
  if (evidence) await row.screenshot({ path: screenshot("overview") });
  await expect(row.getByText(label, { exact: true })).toBeVisible();
  await expect(row.getByText("Earlier replies · history", { exact: true })).toBeVisible();
  await page.goto(fixture.rfq);
  const header = page.getByRole("heading", { name: "Supplier replies", exact: true }).locator("../..");
  if (evidence) await header.locator("..").screenshot({ path: screenshot("rfq") });
  await expect(header.getByText(label, { exact: true })).toBeVisible();
}

test.afterAll(closePool);

for (const javaScriptEnabled of [true, false]) {
  test.describe(`JS ${javaScriptEnabled ? "on" : "off"}`, () => {
    test.use({ javaScriptEnabled });

    test("an old-thread quote is history, not a reply to the current revision", async ({ page }) => {
      const fixture = await revisedRfq();
      expect(await fixture.oldReply("Total: $17.00")).toMatchObject({ correlationStatus: "correlated" });
      await expectReplyBadges(page, fixture, "Awaiting reply to rev 2");
      await expect(page.getByText("Earlier revision · history", { exact: true })).toBeVisible();
      await expect(page.getByText("This reply answers a superseded RFQ revision and cannot become a quote.")).toBeVisible();
    });

    test("late negative replies do not change the current reviewed quote badge", async ({ page }) => {
      const fixture = await revisedRfq();
      const { quoteId } = await recordReply(getObjectStore(), avery, fixture.rfqId, {
        status: "received", repliedAt: fixture.sentAt, evidence: { sourceKind: "human_entry", sourceRef: "Synthetic reply to revision 2" },
      });
      const view = await getQuoteView(avery, quoteId!);
      await saveQuoteRevision(avery, view.id, view.lockVersion, {
        currency: "USD", taxBasis: "exclusive",
        freightStatus: "not_applicable", taxStatus: "not_applicable", feesStatus: "not_applicable", discountStatus: "not_applicable",
        lines: view.requested.map((line) => ({
          description: line.description, quantity: line.quantity, unit: line.unit, unitPrice: "2", matchStatus: "matched", rfqLineId: line.id,
        })),
      });
      await submitQuoteForReview(avery, view.id, view.lockVersion + 1);
      await reviewQuote(avery, view.id, view.lockVersion + 2, { confirmed: true, discrepanciesAcknowledged: true });
      const cases = [
        ["no-bid", "No bid."],
        ["decline", "We decline to quote."],
        ["bounce", "Synthetic delivery failure"],
      ] as const;
      for (const [index, [kind, body]] of cases.entries()) {
        const bounced = kind === "bounce";
        const old = await fixture.oldReply(body, bounced, (index + 1) * 1000);
        expect(old).toMatchObject({
          correlationStatus: "correlated", replyKind: bounced ? "bounce" : "no_bid",
          replyId: bounced ? null : expect.any(String),
        });
        await expectReplyBadges(page, fixture, "Quote reviewed", `-${kind}`);
        await expect(page.getByText("Reviewed · used for comparison", { exact: true })).toBeVisible();
        await expect(page.getByText("Earlier revision · history", { exact: true })).toHaveCount(bounced ? index : index + 1);
        if (bounced) {
          const { rows } = await getPool().query(
            "select reply_kind, rfq_reply_id, correlated_rfq_id from inbound_messages where org_id = $1 and id = $2",
            [avery.orgId, old.inboundId],
          );
          expect(rows).toEqual([{ reply_kind: "bounce", rfq_reply_id: null, correlated_rfq_id: fixture.rfqId }]);
        }
      }
      const { comparison } = await previewComparison(avery, fixture.packageId);
      expect(comparison?.input.offers.find((offer) => offer.rfqId === fixture.rfqId)).toMatchObject({
        replyStatus: "received", quote: { id: quoteId, answersCurrentRfqRevision: true },
      });
    });
  });
}
