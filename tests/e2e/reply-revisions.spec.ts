import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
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
  await approveBatch(avery, runId, { approvalId: batch.approvalId, expectedBatchSha256: batch.batchSha256, mailboxId: mailbox.id });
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
    overview, rfq,
    oldReply: (text: string, bounce = false, offset = 1000) => ingestInboundMessage(store, avery.orgId, mailbox.id, {
      providerMessageId: `${key}-${offset}`, providerThreadId: sent.provider_thread_id, inReplyTo: sent.provider_message_id,
      senderEmail: bounce ? "<>" : sent.recipient_email, recipientEmail: mailbox.address, subject: `Re: ${sent.subject}`,
      bodyText: text, receivedAt: new Date(sentAt.getTime() + offset), ...(bounce && { envelopeKind: "bounce" }),
    }),
  };
}

async function expectReplyBadges(page: Page, fixture: Awaited<ReturnType<typeof revisedRfq>>, label: string, earlierLabel: string) {
  const evidence = process.env.PIER_REVISION_SCREENSHOTS;
  const phase = process.env.PIER_REVISION_SCREENSHOT_PHASE;
  const screenshot = (surface: string) => `${evidence}/${test.info().titlePath.join("-")}-${phase}-${surface}.png`;
  await page.goto(fixture.overview);
  const row = page.locator(`a[href="${fixture.rfq}"]`);
  if (evidence) await row.screenshot({ path: screenshot("overview") });
  await expect(row.getByText(label, { exact: true })).toBeVisible();
  await expect(row.getByText(earlierLabel, { exact: true })).toBeVisible();
  await page.goto(fixture.rfq);
  const card = page.getByRole("heading", { name: "Supplier reply" }).locator("../..");
  if (evidence) await card.screenshot({ path: screenshot("rfq") });
  await expect(card.getByText(label, { exact: true })).toBeVisible();
}

test.afterAll(closePool);

for (const javaScriptEnabled of [true, false]) {
  test.describe(`JS ${javaScriptEnabled ? "on" : "off"}`, () => {
    test.use({ javaScriptEnabled });

    test("an old-thread quote is history, not a reply to the current revision", async ({ page }) => {
      const fixture = await revisedRfq();
      expect(await fixture.oldReply("Total: $17.00")).toMatchObject({ correlationStatus: "correlated" });
      await expectReplyBadges(page, fixture, "Awaiting reply to rev 2", "Earlier replies · history");
      await expect(page.getByText("Earlier revision · history", { exact: true })).toBeVisible();
      await expect(page.getByText("This reply answers a superseded RFQ revision and cannot become a quote.")).toBeVisible();
    });

  });
}
