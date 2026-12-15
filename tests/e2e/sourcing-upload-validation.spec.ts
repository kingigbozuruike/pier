import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { avery } from "../integration/helpers";

test.beforeAll(() => loadLocalEnv());
test.afterAll(closePool);

for (const javaScriptEnabled of [true, false]) {
  test(`blank quote deadline cannot create a stranded run and keeps job details (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      const reference = `NO-DEADLINE-${randomUUID()}`;
      await page.goto("/sourcing");
      await page.getByLabel("Job reference").fill(reference);
      await page.getByLabel("Need-by date").fill("2099-03-15");
      await page.getByLabel("Delivery location", { exact: true }).fill("Synthetic deadline validation site");
      await page.getByLabel("Delivery postal code").fill("78701");
      await page.getByLabel("Takeoff file").setInputFiles({ name: "synthetic.csv", mimeType: "text/csv", buffer: Buffer.from(
        "Item,Description,Spec,Qty,UOM,Notes\nW-01,THHN copper building wire,UL 83,10,FT,Synthetic only\n",
      ) });
      await page.getByRole("button", { name: "Start sourcing", exact: true }).click();
      await expect(page.getByRole("button", { name: "Start sourcing", exact: true }).locator("..").getByRole("alert")).toContainText("Check the job dates");
      await expect(page.getByText("Choose a quote deadline so Pier knows when to stop waiting", { exact: true })).toBeVisible();
      await expect(page.getByLabel("Job reference")).toHaveValue(reference);
      await expect(page.getByLabel("Need-by date")).toHaveValue("2099-03-15");
      await expect(page.getByLabel("Delivery location", { exact: true })).toHaveValue("Synthetic deadline validation site");
      await expect(page.getByLabel("Quotes due")).toHaveValue("");
      expect((await getPool().query("select id from projects where org_id = $1 and job_reference = $2", [avery.orgId, reference])).rows).toEqual([]);
    } finally { await context.close(); }
  });
}
