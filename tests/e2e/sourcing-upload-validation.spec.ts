import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { ARTIFACT_LIMITS } from "../../src/server/artifacts/service";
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

test("the takeoff size limit shown on /sourcing is the limit the server enforces", async ({ page }) => {
  const limit = ARTIFACT_LIMITS.takeoff_csv.maxBytes;
  const label = `${limit / (1024 * 1024)} MB`;
  await page.goto("/sourcing");
  await expect(page.getByText(`UTF-8 CSV, up to ${label}.`, { exact: false })).toBeVisible();
  const reference = `TOO-LARGE-${randomUUID()}`;
  await page.getByLabel("Job reference").fill(reference);
  await page.getByLabel("Need-by date").fill("2099-03-15");
  await page.getByLabel("Quotes due").fill("2099-03-01");
  await page.getByLabel("Delivery location", { exact: true }).fill("Synthetic size limit site");
  await page.getByLabel("Delivery postal code").fill("78701");
  const header = "Item,Description,Spec,Qty,UOM,Notes\n";
  const row = "W-01,THHN copper building wire,UL 83,10,FT,Synthetic only\n";
  const fits = Buffer.from(header + row.repeat(Math.floor((limit - header.length) / row.length)));
  expect(fits.length).toBeLessThanOrEqual(limit);
  const over = Buffer.concat([fits, Buffer.alloc(limit - fits.length + 1, "\n")]);
  await page.getByLabel("Takeoff file").setInputFiles({ name: "too-large.csv", mimeType: "text/csv", buffer: over });
  await page.getByRole("button", { name: "Start sourcing", exact: true }).click();
  await expect(page.getByText(`The file is larger than the ${label} limit`, { exact: true })).toBeVisible();
  expect((await getPool().query("select id from projects where org_id = $1 and job_reference = $2", [avery.orgId, reference])).rows).toEqual([]);
});
