import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openSplitRecommendationScenario } from "../fixtures/sourcing/split-recommendation";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(() => closePool());
for (const javaScriptEnabled of [true, false]) {
  test(`sourcing run shows a source-linked split-supplier recommendation (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      await page.goto(`/sourcing/${fixture.runId}`);
      await expect(page.getByText(/Local synthetic workspace/)).toBeVisible();
      const panel = page.getByRole("region", { name: "Package sourcing plan" });
      await expect(panel.getByText("Definitive recommendation", { exact: true })).toBeVisible();
      await expect(panel.getByText("Landed cost: 82.00 USD", { exact: true })).toBeVisible();
      await expect(panel.getByText(/2 suppliers/)).toBeVisible();
      for (const [supplier, line] of [["Birch split wire (synthetic)", "Line 1: Synthetic split copper — 10 FT"], ["Maple split lighting (synthetic)", "Line 2: Synthetic split luminaire — 10 EA"]]) {
        const assignment = panel.getByRole("heading", { name: supplier, exact: true }).locator("..");
        await expect(assignment).toContainText(line!);
        const source = assignment.getByRole("link", { name: "Quote revision 1" });
        expect((await page.request.get((await source.getAttribute("href"))!)).status()).toBe(200);
      }
      const replay = await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json();
      expect(replay.recommendations[0].result.sourcingPlan.best.supplierCount).toBe(2);
    } finally { await context.close(); await fixture.close(); }
  });
}
