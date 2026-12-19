import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getObjectStore } from "../../src/server/storage/object-store";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery, sam } from "../integration/helpers";

let oldestId: string;
let privateId: string;
test.beforeAll(async () => {
  loadLocalEnv();
  const job = electricalJob({ jobReference: `NAV-BROWSER-${randomUUID()}`, needBy: "2099-03-15", responseDue: "2099-03-01" });
  const file = { filename: "synthetic.csv", bytes: Buffer.from("Item,Description,Spec,Qty,UOM,Notes\nW-1,THHN copper wire,UL 83,10,FT,Synthetic only\n") };
  const store = getObjectStore();
  for (let i = 0; i < 32; i++) {
    const run = await startSourcingFromTakeoff(store, avery, { ...job, packageName: `Navigation ${i}` }, file);
    if (!i) oldestId = run.runId;
  }
  privateId = (await startSourcingFromTakeoff(store, sam, job, file)).runId;
});
test.afterAll(closePool);

for (const javaScriptEnabled of [true, false]) {
  test(`older sourcing runs stay reachable past the first page (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      await page.goto("/sourcing");
      const oldest = page.locator(`a[href="/sourcing/${oldestId}"]`);
      const hidden = page.locator(`a[href="/sourcing/${privateId}"]`);
      await expect(oldest).toHaveCount(0);
      await expect(hidden).toHaveCount(0);
      await page.getByRole("link", { name: "Older runs", exact: true }).click();
      await expect(oldest).toBeVisible();
      await expect(hidden).toHaveCount(0);
      await oldest.click();
      await expect(page).toHaveURL(new RegExp(`/sourcing/${oldestId}$`));
      await expect(page.getByRole("note").filter({ hasText: "Local workspace" }).first()).toBeVisible();
      await page.goBack();
      await page.getByRole("link", { name: "Newest runs", exact: true }).click();
      await expect(page).toHaveURL(/\/sourcing$/);
      await expect(oldest).toHaveCount(0);
    } finally { await context.close(); }
  });
}
