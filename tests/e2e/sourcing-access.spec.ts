import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { previewComparison, reviewRecommendation } from "../../src/server/comparison/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { getRunWorkspace } from "../../src/server/sourcing/workspace";
import { getObjectStore } from "../../src/server/storage/object-store";
import { openSplitRecommendationScenario } from "../fixtures/sourcing/split-recommendation";
import { avery, jordan, sam } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(closePool);

async function visibleDenial(page: Page) {
  await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
  await expect(page.getByText("This page does not exist, or you do not have access to it.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to projects", exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Birch|Cedar|Maple|Recommendation|82.00/);
}

test("linked quote, RFQ and comparison denials are readable without JavaScript; owner controls still work", async ({ browser }) => {
  const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    await context.addCookies([{ name: "pier_local_identity", value: `${avery.userId}:${avery.orgId}`, url: "http://localhost:3000" }]);
    const page = await context.newPage();
    await page.goto(`/sourcing/${fixture.runId}`);
    const quote = (await page.getByRole("link", { name: /^Quote revision/ }).first().getAttribute("href"))!;
    const rfq = quote.split("/quotes/")[0]!;
    const comparison = `${quote.split("/rfqs/")[0]!}/comparison`;
    const preview = await previewComparison(avery, fixture.packageId);
    const saved = await reviewRecommendation(avery, fixture.packageId, preview.comparison!.inputVersion, {
      decision: "insufficient_evidence", rationale: "Synthetic internal snapshot for access-denied regression coverage.",
    });
    const real = [quote, rfq, comparison, `${comparison}/${saved.snapshotId}`];
    for (const path of real) expect((await page.request.get(path)).status()).toBe(200);
    const missing = [
      `${rfq}/quotes/${randomUUID()}`, `${rfq}/quotes/malformed`,
      `${rfq.slice(0, rfq.lastIndexOf("/") + 1)}${randomUUID()}`,
      `${comparison}/${randomUUID()}`, `${comparison}/malformed`,
    ];
    for (const actor of [sam, jordan]) {
      await context.addCookies([{ name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: "http://localhost:3000" }]);
      for (const path of [...real, ...missing]) {
        const response = await page.goto(path);
        expect(response!.status()).toBe(404);
        await visibleDenial(page);
        expect(await response!.text()).not.toContain(fixture.packageId);
      }
    }
    await page.getByRole("link", { name: "Back to projects", exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
    for (const path of ["/not-found", "/sourcing/not-found"]) {
      const denial = await page.request.post(path, { form: { reason: "DO_NOT_REFLECT_PRIVATE_REASON" } });
      expect(denial.status()).toBe(404);
      expect(await denial.text()).toContain("<h1>Not found</h1>");
      expect(await denial.text()).not.toContain("DO_NOT_REFLECT_PRIVATE_REASON");
    }
  } finally { await context.close(); await fixture.close(); }
});

for (const kind of ["override", "revised run"] as const) {
  test(`tenant-switched old native ${kind} form redirects with GET to a readable 404, without writes`, async ({ browser }) => {
    const fixture = await openSplitRecommendationScenario(avery, getObjectStore());
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      await context.addCookies([{ name: "pier_local_identity", value: `${avery.userId}:${avery.orgId}`, url: "http://localhost:3000" }]);
      const page = await context.newPage();
      const path = `/sourcing/${fixture.runId}`;
      await page.goto(path);
      await expect(page.getByText(/Local synthetic workspace/)).toBeVisible();
      if (kind === "override") {
        await page.getByLabel(/Birch split wire/).uncheck();
        await page.getByLabel(/Cedar split wire/).check();
      }
      const reason = `Private old ${kind} reason must not enter the denial page`;
      await page.getByLabel(kind === "override" ? "Override reason" : "Reason for revised run", { exact: true }).fill(reason);
      const before = await getRunWorkspace(avery, fixture.runId);
      const outbound = await getPool().query("select * from outbound_messages where run_id = $1 order by id", [fixture.runId]);
      const approvals = await getPool().query("select * from sourcing_batch_approvals where run_id = $1 order by id", [fixture.runId]);
      const switcher = await context.newPage();
      await switcher.goto("/");
      await switcher.getByLabel("Synthetic buyer").selectOption(`${sam.userId}:${sam.orgId}`);
      await switcher.getByRole("button", { name: "Switch buyer", exact: true }).click();
      await expect(switcher.getByRole("banner").getByText("Southgate Construction (synthetic)", { exact: true })).toBeVisible();
      await page.bringToFront();
      const post = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === path);
      await page.getByRole("button", { name: kind === "override" ? "Save package override" : "Request revised run", exact: true }).click();
      expect((await post).status()).toBe(303);
      await visibleDenial(page);
      const response = await page.request.get(page.url());
      expect(response.status()).toBe(404);
      expect(await response.text()).not.toContain(reason);
      expect(await response.text()).not.toContain(fixture.runId);
      expect(await getRunWorkspace(avery, fixture.runId)).toEqual(before);
      expect((await getPool().query("select * from outbound_messages where run_id = $1 order by id", [fixture.runId])).rows).toEqual(outbound.rows);
      expect((await getPool().query("select * from sourcing_batch_approvals where run_id = $1 order by id", [fixture.runId])).rows).toEqual(approvals.rows);
      await page.getByRole("link", { name: "Back to projects", exact: true }).click();
      await expect(page).toHaveURL(/\/$/);
    } finally { await context.close(); await fixture.close(); }
  });
}
