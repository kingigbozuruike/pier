import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { getSourcingReview } from "../../src/server/sourcing/review-queue";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getObjectStore } from "../../src/server/storage/object-store";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery } from "../integration/helpers";

let runId: string;
let batchHash: string;
let plannedSupplierCount: number;
let mailbox: Awaited<ReturnType<typeof configureSourcingMailbox>>;
const label = (name: string) => `${name} (workbench)`;
test.beforeAll(async () => {
  loadLocalEnv();
  const tag = randomUUID().slice(0, 8);
  const lighting = `bench.${tag}.lighting`, wire = `bench.${tag}.wire`;
  const contact = (name: string) => [{ name, email: `${name.split(" ")[0]!.toLowerCase()}@${tag}.bench.example`, rfqDefault: true }];
  await importSupplierDirectory(avery, {
    categories: [{ code: lighting, name: "Lighting", terms: [`LED troffer ${tag}`] }, { code: wire, name: "Wire & cable", terms: [`Copper cable ${tag}`] }],
    suppliers: [
      { name: label("Lumen Works"), contacts: contact("Ana Ruiz"), capabilities: [{ category: lighting }, { category: wire }], servicePostalPrefixes: ["787"] },
      { name: label("Alto Lighting"), contacts: contact("Sara Finn"), capabilities: [{ category: lighting }], servicePostalPrefixes: ["750"] },
      { name: label("Arc & Field"), contacts: contact("Jan Bright"), capabilities: [{ category: lighting, excludedTerms: ["recessed"] }], servicePostalPrefixes: ["787"] },
      { name: label("Northbeam Supply"), capabilities: [{ category: lighting }], servicePostalPrefixes: ["787"] },
      { name: label("Copperline"), contacts: contact("Sol Hart"), capabilities: [{ category: wire }], servicePostalPrefixes: ["787"] },
    ],
  });
  ({ runId } = await startSourcingFromTakeoff(getObjectStore(), avery, electricalJob({
    jobReference: `WORKBENCH-${tag}`, needBy: "2099-03-15", responseDue: "2099-03-01",
  }), { filename: "bench.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\nE-1,Recessed LED troffer ${tag},4000K,48,EA,\nE-2,Copper cable ${tag},THHN,24,FT,\n`) }));
  await drainJobs(JOB_DEFINITIONS);
  plannedSupplierCount = (await getSourcingReview(avery, runId)).directory.suppliers.length;
  mailbox = await configureSourcingMailbox(avery, { address: `bench-${tag}@buyer.example`, displayName: "Workbench fixture", enabled: true });
  batchHash = (await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id })).batchSha256;
});

test.afterAll(async () => {
  if (mailbox) await configureSourcingMailbox(avery, { ...mailbox, enabled: false });
  await closePool();
});

test("preserves lot, acknowledgement and three pins across both views without changing the exact batch", async ({ page }) => {
  const queuePath = `/sourcing/${runId}`;
  await page.goto(queuePath);
  const batchButton = page.getByRole("button", { name: "Review 2 RFQs", exact: true });
  const approval = page.getByRole("dialog", { name: "One batch approval" });
  await batchButton.click();
  const exactBefore = await approval.locator("summary").allTextContents();
  await expect(approval.locator('input[name="batchSha256"]')).toHaveValue(batchHash);
  await approval.getByRole("button", { name: "Close dialog" }).click();
  await page.getByRole("button", { name: "Accept one supplier" }).click();
  await page.getByRole("button", { name: `Save ${label("Lumen Works")} for comparison` }).click();

  const searchAll = page.getByRole("link", { name: "Search all suppliers", exact: true });
  const footer = page.getByRole("link", { name: "Search all suppliers for lighting" });
  await expect(footer).toHaveAttribute("href", await searchAll.getAttribute("href") ?? "");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await footer.click();
  await expect(page).toHaveURL(/\/suppliers\?lot=\d+$/);
  const find = page.getByRole("heading", { name: "Find suppliers" });
  await expect(find).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.getByText("Directory as planned", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "4 suppliers in Lighting" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Lighting reviewed" })).toBeVisible();
  await expect(page.getByRole("button", { name: `Remove ${label("Lumen Works")} from comparison` })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: `Save ${label("Alto Lighting")} for comparison` }).click();
  await page.getByRole("button", { name: `Save ${label("Northbeam Supply")} for comparison` }).click();
  const fourth = page.getByRole("button", { name: `Save ${label("Arc & Field")} for comparison` });
  await fourth.click();
  const compare = page.getByRole("dialog", { name: "Compare suppliers" });
  await expect(compare.getByRole("heading", { name: "Compare suppliers" })).toBeFocused();
  await expect(compare.getByRole("status")).toContainText("Comparison full");
  await expect(compare.getByRole("heading", { level: 3 })).toHaveCount(3);
  await expect(compare.getByRole("heading", { name: label("Arc & Field") })).toHaveCount(0);
  const card = (name: string) => compare.getByRole("listitem").filter({ has: page.getByRole("heading", { name: label(name), exact: true }) });
  await expect(card("Lumen Works")).toContainText("Planned RFQ recipientAna Ruiz");
  await expect(card("Lumen Works")).not.toContainText("not an RFQ recipient");
  await expect(card("Alto Lighting")).toContainText("Directory contact as planned (not an RFQ recipient for this scope)Sara Finn");
  await expect(card("Northbeam Supply")).not.toContainText("Planned RFQ recipient");
  await page.keyboard.press("Escape");
  await expect(fourth).toBeFocused();
  await expect(fourth).toHaveAttribute("aria-pressed", "false");

  const search = page.getByRole("searchbox", { name: "Search directory" });
  await search.fill("nothing matches this");
  await expect(page.getByText("No matches", { exact: true })).toBeVisible();
  await page.getByRole("region", { name: "Suppliers as planned" }).getByRole("button", { name: "Clear search & filters" }).click();
  expect(plannedSupplierCount).toBeGreaterThanOrEqual(5);
  await expect(page.getByRole("status")).toHaveText(`${plannedSupplierCount} suppliers`);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.getByRole("link", { name: "Back to review queue" }).click();
  await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.getByRole("button", { name: /Lighting 1 proposed/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "Single source accepted" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Compare 3" })).toBeVisible();
  await batchButton.click();
  expect(await approval.locator("summary").allTextContents()).toEqual(exactBefore);
  await expect(approval.locator('input[name="batchSha256"]')).toHaveValue(batchHash);
  expect((await getPool().query("select id from outbound_messages where run_id = $1", [runId])).rows).toEqual([]);
});

test("restores the mobile lot filter from the URL and filters the planning snapshot by contact", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await context.newPage();
  try {
    await page.goto(`/sourcing/${runId}`);
    await page.getByRole("link", { name: "Find another lighting supplier" }).click();
    await expect(page.getByRole("status").filter({ hasText: "4 suppliers in Lighting" })).toBeVisible();
    const lightingUrl = page.url();
    await page.reload();
    await expect(page).toHaveURL(lightingUrl);
    await expect(page.getByRole("status").filter({ hasText: "4 suppliers in Lighting" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await page.goto(`${lightingUrl}&routing=unqualified`);
    await expect(page.getByRole("button", { name: label("Copperline"), exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: label("Lumen Works"), exact: true })).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: /^[1-9]\d* suppliers? in Lighting$/ })).toBeVisible();
    await page.goto(lightingUrl);
    const filters = page.getByRole("button", { name: "Filters (1 active)" });
    await filters.click();
    const filterDialog = page.getByRole("dialog", { name: "Filter suppliers" });
    await filterDialog.getByLabel("RFQ recipient").selectOption("missing");
    await filterDialog.getByRole("button", { name: "Show 1 supplier" }).click();
    await expect(page.getByRole("status").filter({ hasText: "1 supplier in Lighting" })).toBeVisible();
    await expect(page.getByRole("button", { name: label("Northbeam Supply"), exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: label("Lumen Works"), exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Show all lots" }).click();
    await expect(page).not.toHaveURL(/lot=/);
    await expect(page).toHaveURL(/recipient=missing/);
  } finally {
    await context.close();
  }
});
