import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openReplyRetryScenario } from "../fixtures/sourcing/reply-retry";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(() => closePool());

for (const javaScriptEnabled of [true, false]) {
  for (const failedAttempts of [1, 3] as const) {
    test(`received reply attempt ${failedAttempts} is distinct from named overdue RFQs; recovery retains v1 (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
      const fixture = await openReplyRetryScenario(avery, getObjectStore(), failedAttempts);
      const context = await browser.newContext({ javaScriptEnabled });
      try {
        const page = await context.newPage();
        await page.goto(`/sourcing/${fixture.runId}`);
        await expect(page.getByText(/Local synthetic workspace/)).toBeVisible();
        await expect(page.getByRole("heading", { name: "Recommendation · version 1" })).toBeVisible();
        if (failedAttempts === 3) {
          await expect(page.getByRole("heading", { name: "Reply received, needs attention" })).toHaveCount(1);
          await expect(page.getByText(`A reply to ${fixture.failedRfq} could not be processed and will be retried`)).toBeVisible();
          await expect(page.getByText(/do not repeat the approval or ask the supplier to resend/)).toBeVisible();
        }
        const request = page.getByRole("listitem").filter({ hasText: fixture.failedRfq });
        await expect(request).toContainText("reply received, needs attention");
        await expect(request).not.toContainText(/overdue|awaiting reply/);
        await expect(page.getByText(`The response deadline passed for ${fixture.overdueRfq} (${fixture.overdueSupplier}).`)).toBeVisible();
        const table = page.getByRole("table", { name: "Suppliers side by side" });
        const headers = await table.getByRole("columnheader").allTextContents();
        const column = headers.findIndex((text) => text.includes(fixture.failedRfq)) - 1;
        expect(column).toBeGreaterThanOrEqual(0);
        const cell = (row: string) => table.getByRole("row").filter({ has: page.getByRole("rowheader", { name: row, exact: true }) }).getByRole("cell").nth(column);
        const unreadable = "A reply was received but could not yet be read. Pier will retry processing it, and the recommendation may change.";
        await expect(cell("Status")).toContainText(unreadable);
        await expect(cell("Status")).not.toContainText("No reply has been recorded.");
        await expect(cell("Evidence")).toHaveText("Reply received — processing retry pending");
        // A genuinely unanswered supplier remains distinct in the same recommendation.
        await expect(table.getByText("No reply has been recorded.", { exact: true })).toHaveCount(1);
        const before = await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json();
        await fixture.recover();
        await expect(async () => {
          if (!javaScriptEnabled) await page.reload();
          await expect(page.getByRole("heading", { name: "Recommendation · version 2" })).toBeVisible({ timeout: 1000 });
        }).toPass({ timeout: 20_000, intervals: [1000] });
        await expect(page.getByRole("heading", { name: "Reply received, needs attention" })).toHaveCount(0);
        await expect(request).toContainText("quote received");
        await expect(request).not.toContainText(/needs attention|overdue/);
        const after = await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json();
        expect(after.recommendations).toHaveLength(2);
        expect(after.recommendations[0]).toEqual(before.recommendations[0]);
        await page.getByRole("link", { name: "Version 1", exact: true }).click();
        await expect(page.getByRole("heading", { name: "Recommendation · version 1" })).toBeVisible();
        await expect(cell("Status")).toContainText(unreadable);
        await expect(cell("Evidence")).toHaveText("Reply received — processing retry pending");
      } finally { await context.close(); await fixture.close(); }
    });
  }
}
