import { randomUUID } from "node:crypto";
import { E2E_ORIGIN } from "./origin";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openSplitRecommendationScenario } from "../fixtures/sourcing/split-recommendation";
import { quoteText } from "../fixtures/sourcing/quote-evidence";
import { day } from "../fixtures/sourcing/auto-recommendation";
import { avery, jordan, sam } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(closePool);
for (const javaScriptEnabled of [true, false]) {
  for (const newer of ["contractor choice", "recommendation version"] as const) {
    test(`stale ${newer} preserves feedback, reason and selections (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
      const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
      const context = await browser.newContext({ javaScriptEnabled });
      try {
        const stale = await context.newPage();
        const current = await context.newPage();
        const path = `/sourcing/${fixture.runId}`;
        await stale.goto(path);
        await stale.getByLabel(/Maple split lighting/).uncheck();
        await stale.getByLabel(/Oak split lighting/).check();
        const reason = `Keep my attempted ${newer} reason, not a silent discard.`;
        await stale.getByLabel("Override reason", { exact: true }).fill(reason);
        const before = await (await stale.request.get(`${path}/replay`)).json();
        if (newer === "contractor choice") {
          await current.goto(path);
          await current.getByLabel(/Birch split wire/).uncheck();
          await current.getByLabel(/Cedar split wire/).check();
          await current.getByLabel("Override reason", { exact: true }).fill("Current tab's successful Cedar choice");
          await current.getByRole("button", { name: "Save package override", exact: true }).click();
          await expect(current.getByRole("region", { name: "Contractor package override", exact: true })).toContainText("102.00 USD");
        } else {
          const message = fixture.sent.find((m) => m.recipient_email === "rfq@birch-split.example")!;
          fixture.adapter.pushInbound(fixture.mailbox, { providerMessageId: `stale-${randomUUID()}`, providerThreadId: message.provider_thread_id,
            inReplyTo: message.provider_message_id, senderEmail: message.recipient_email, recipientEmail: fixture.mailbox.address,
            subject: `Re: ${message.subject}`, receivedAt: new Date(fixture.now.getTime() + 1000),
            bodyText: quoteText({ reference: message.rfq_reference, through: day(fixture.now, 21), deliveryBy: day(fixture.now, 30), price: 4, freight: 1, total: 41, lines: [{ quantity: "10", unit: message.unit }] }),
          });
          await fixture.cycle();
          await current.goto(path);
          await expect(current.getByRole("heading", { name: "Recommendation · version 2", exact: true })).toBeVisible();
        }
        // Exercise live refresh too: it must not silently advance the editing form's concurrency token.
        await stale.bringToFront();
        if (javaScriptEnabled) {
          if (newer === "contractor choice") await expect(stale.getByRole("region", { name: "Contractor package override", exact: true })).toBeVisible();
          else await expect(stale.getByRole("heading", { name: "Recommendation · version 2", exact: true })).toBeVisible();
          await expect(stale.getByLabel("Override reason", { exact: true })).toHaveValue(reason);
        }
        const expected = await (await current.request.get(`${path}/replay`)).json();
        await stale.getByRole("button", { name: "Save package override", exact: true }).click();
        const overrideForm = stale.getByRole("button", { name: "Save package override", exact: true }).locator("..");
        await expect(overrideForm.getByRole("alert").filter({ hasText: /changed since you opened|newer/ })).toBeVisible();
        await expect(overrideForm.getByRole("alert")).toContainText(/Reload.*review/i);
        await expect(overrideForm.getByRole("alert")).not.toContainText("Reload and try again");
        expect((await overrideForm.getByRole("alert").innerText()).match(/Reload and review the latest recommendation/g)).toHaveLength(1);
        await expect(overrideForm.getByRole("link")).toHaveCount(1);
        await expect(overrideForm.getByRole("link", { name: "Reload", exact: true })).toBeVisible();
        await expect(stale.getByLabel("Override reason", { exact: true })).toHaveValue(reason);
        await expect(stale.getByLabel(/Birch split wire/)).toBeChecked();
        await expect(stale.getByLabel(/Oak split lighting/)).toBeChecked();
        await expect(stale.getByLabel(/Maple split lighting/)).not.toBeChecked();
        await expect(stale.getByRole("button", { name: "Request revised run", exact: true }).locator("..").getByRole("alert")).toHaveCount(0);
        await expect(stale.getByLabel("Reason for revised run", { exact: true })).toBeEmpty();
        expect(stale.url()).not.toContain("reason=");
        const rejected = await (await stale.request.get(`${path}/replay`)).json();
        expect(rejected.contractorReviews).toEqual(expected.contractorReviews);
        expect(rejected.recommendations).toEqual(expected.recommendations);
        expect(rejected.recommendationInputs).toEqual(expected.recommendationInputs);
        expect(rejected.recommendations[0]).toEqual(before.recommendations[0]);
      } finally { await context.close(); await fixture.close(); }
    });
  }
}

test("private sourcing pages have a native visible 404 for an excluded project buyer and another tenant", async ({ browser }) => {
  const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
  try {
    for (const actor of [jordan, sam]) {
      const context = await browser.newContext({ javaScriptEnabled: false });
      try {
        await context.addCookies([{ name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: E2E_ORIGIN }]);
        const page = await context.newPage();
        const response = await page.goto(`/sourcing/${fixture.runId}`);
        expect(response!.status()).toBe(404);
        await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
        await expect(page.getByText("This page does not exist, or you do not have access to it.")).toBeVisible();
        await expect(page.getByRole("link", { name: "Back to projects", exact: true })).toBeVisible();
        await expect(page.locator("body")).not.toContainText(/Birch|Cedar|Maple|Recommendation|82.00/);
        expect((await page.request.get(`/sourcing/${fixture.runId}/replay`)).status()).toBe(404);
        await page.getByRole("link", { name: "Back to projects", exact: true }).click();
        await expect(page).toHaveURL(/\/$/);
      } finally { await context.close(); }
    }
  } finally { await fixture.close(); }
});
