import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openSplitRecommendationScenario } from "../fixtures/sourcing/split-recommendation";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(closePool);
for (const javaScriptEnabled of [true, false]) {
  test(`overrides a compatible complete set when mixed tax bases prevent ranking (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const fixture = await openSplitRecommendationScenario(avery, getObjectStore(), { mixedTaxBases: true });
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      await page.goto(`/sourcing/${fixture.runId}`);
      const replay = async () => (await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json());
      const original = await replay();
      const outbound = async () => (await getPool().query("select * from outbound_messages where run_id = $1 order by id", [fixture.runId])).rows;
      const sent = await outbound();
      const save = page.getByRole("button", { name: "Save package override", exact: true });
      await expect(save).toBeEnabled();
      await expect(page.getByText(/Pier could not rank a complete plan/)).toBeVisible();
      await page.getByLabel(/Birch split wire/).check();
      await page.getByLabel(/Oak split lighting/).check();
      await page.getByLabel("Override reason", { exact: true }).fill("Choose a compatible whole-package set without ranking different tax bases.");
      await save.click();
      await expect(save.locator("..").getByRole("alert")).toContainText("These offers do not form a validated complete package plan");
      expect((await replay()).contractorReviews).toHaveLength(0);
      await page.getByLabel(/Birch split wire/).uncheck();
      await page.getByLabel(/Cedar split wire/).check();
      await save.click();
      const choice = page.getByRole("region", { name: "Contractor package override", exact: true });
      await expect(choice).toContainText("Chosen landed cost: 112.00 USD");
      await expect(choice).toContainText("Cedar split wire");
      await expect(choice).toContainText("Oak split lighting");
      expect((await replay()).recommendations).toEqual(original.recommendations);
      expect(await outbound()).toEqual(sent);
    } finally { await context.close(); await fixture.close(); }
  });
  test(`contractor overrides a complete split plan and requests a revised run without sending (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      const posts: string[] = [];
      page.on("request", (r) => { if (r.method() === "POST") posts.push(r.url()); });
      await page.goto(`/sourcing/${fixture.runId}`);
      await expect(page.getByRole("note").filter({ hasText: "Local workspace" }).first()).toBeVisible();
      const original = await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json();
      const outbound = async () => (await getPool().query("select * from outbound_messages where run_id = $1 order by id", [fixture.runId])).rows;
      const approval = async () => (await getPool().query("select * from sourcing_batch_approvals where run_id = $1 order by id", [fixture.runId])).rows;
      const before = { outbound: await outbound(), approval: await approval() };
      const save = page.getByRole("button", { name: "Save package override", exact: true });
      const form = save.locator("..");
      await save.click();
      await expect(form.getByRole("alert")).toContainText("Check the request");
      await page.getByLabel(/Birch split wire/).uncheck();
      await page.getByLabel(/Cedar split wire/).check();
      await page.getByLabel("Override reason", { exact: true }).fill("Use Cedar for this internal package choice; retain the original evidence.");
      await save.click();
      const choice = page.getByRole("region", { name: "Contractor package override", exact: true });
      await expect(choice).toContainText("Chosen landed cost: 102.00 USD");
      await expect(choice).toContainText("Cedar split wire");
      await expect(choice).toContainText("Maple split lighting");
      await expect(choice).not.toContainText("Birch split wire");
      await expect(page.getByText("Pier's original recommendation — retained unchanged beside your override.")).toBeVisible();
      await expect(page.getByRole("region", { name: "Package sourcing plan", exact: true })).toContainText("Landed cost: 82.00 USD");
      for (const source of await choice.getByRole("link", { name: "Quote evidence", exact: true }).all()) {
        expect((await page.request.get((await source.getAttribute("href"))!)).status()).toBe(200);
      }
      const revise = page.getByRole("button", { name: "Request revised run", exact: true });
      await revise.click();
      await expect(revise.locator("..").getByRole("alert")).toContainText("Check the request");
      await page.getByLabel("Reason for revised run", { exact: true }).fill("Reconsider coverage before another sourcing batch is proposed.");
      await revise.click();
      await expect(page.getByText("Revised-run request recorded — no new run started", { exact: true })).toBeVisible();
      await expect(choice).toContainText("Chosen landed cost: 102.00 USD");
      expect(posts.length).toBeGreaterThanOrEqual(4);
      for (const url of posts) expect(url).not.toMatch(/reason=|Cedar|coverage/);
      expect(page.url()).not.toMatch(/reason=|Cedar|coverage/);
      const replay = await (await page.request.get(`/sourcing/${fixture.runId}/replay`)).json();
      expect(replay.recommendations).toEqual(original.recommendations);
      expect(replay.recommendationInputs).toEqual(original.recommendationInputs);
      expect(replay.contractorReviews).toHaveLength(2);
      expect(replay.contractorReviews[0]).toMatchObject({ kind: "package_override", plan: { landedTotal: "102.00" } });
      expect(replay.contractorReviews[1]).toMatchObject({ kind: "revision_request", plan: null });
      expect(replay.touchpoints.map((t: { kind: string }) => t.kind)).toEqual(["package_override", "revision_request"]);
      expect(replay.touchpoints.every((t: { active_ms: number | null }) => javaScriptEnabled ? t.active_ms !== null : t.active_ms === null)).toBe(true);
      expect(await outbound()).toEqual(before.outbound);
      expect(await approval()).toEqual(before.approval);
      expect((await getPool().query("select id from sourcing_runs where package_id = $1", [fixture.packageId])).rows).toHaveLength(1);
    } finally { await context.close(); await fixture.close(); }
  });
}
