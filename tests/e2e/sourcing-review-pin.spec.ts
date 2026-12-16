import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openReplyRetryScenario } from "../fixtures/sourcing/reply-retry";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(() => closePool());

for (const javaScriptEnabled of [true, false]) {
  test(`finishing review is pinned to the displayed recommendation version (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const fixture = await openReplyRetryScenario(avery, getObjectStore(), 1);
    const context = await browser.newContext({ javaScriptEnabled });
    const reviews = async () => (await getPool().query(
      `select r.version_no from sourcing_human_touchpoints t
         join sourcing_run_recommendations r on r.org_id = t.org_id and r.id = t.recommendation_id
        where t.run_id = $1 and t.kind = 'recommendation_review' order by t.occurred_at`, [fixture.runId])).rows;
    try {
      const page = await context.newPage();
      await page.goto(`/sourcing/${fixture.runId}`);
      await expect(page.getByRole("heading", { name: "Recommendation · version 1" })).toBeVisible();
      const finish = page.getByRole("button", { name: "Finish review", exact: true });
      await expect(finish).toBeVisible();
      await fixture.recover();
      await expect.poll(async () => (await getPool().query(
        "select count(*)::int as n from sourcing_run_recommendations where run_id = $1", [fixture.runId])).rows[0].n, { timeout: 20_000 }).toBe(2);
      await finish.click();
      await expect(page.getByText(/Version 1 is no longer current\. Review version 2 before finishing\./).first()).toBeVisible();
      expect(await reviews()).toEqual([]);

      await page.goto(`/sourcing/${fixture.runId}?version=1`);
      await expect(page.getByRole("heading", { name: "Recommendation · version 1" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Finish review", exact: true })).toHaveCount(0);
      await page.getByRole("link", { name: "Open the current version", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Recommendation · version 2" })).toBeVisible();
      await page.getByRole("button", { name: "Finish review", exact: true }).click();
      await expect.poll(reviews).toEqual([{ version_no: 2 }]);
    } finally { await context.close(); await fixture.close(); }
  });
}
