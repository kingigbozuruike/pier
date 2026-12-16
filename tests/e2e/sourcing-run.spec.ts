import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { E2E_ORIGIN } from "./origin";
import { expect, test, type Page } from "@playwright/test";
import { sam } from "../integration/helpers";

let worker: ChildProcess;
test.beforeAll(async () => {
  worker = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/sourcing-ui-demo.ts"], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Synthetic worker did not become ready")), 30_000);
    worker.stdout!.on("data", (chunk) => { if (String(chunk).includes("demo worker ready")) { clearTimeout(timer); resolve(); } });
    worker.stderr!.on("data", (chunk) => console.error(String(chunk)));
    worker.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Worker exited: ${code}`)); });
  });
});
test.afterAll(() => { worker?.kill("SIGTERM"); });

async function upload(page: Page, unknown = false) {
  await page.goto("/sourcing");
  await expect(page.getByText(/Local synthetic workspace/)).toBeVisible();
  const [sample] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download sample takeoff" }).click()]);
  expect(sample.suggestedFilename()).toBe("synthetic-takeoff.csv");
  await expect(page).toHaveURL(/\/sourcing$/);
  await page.getByLabel("Job reference").fill(`BROWSER-${Date.now()}-${unknown}`);
  await page.getByLabel("Need-by date").fill("2099-03-15");
  await page.getByLabel("Quotes due").fill("2099-03-01");
  await page.getByLabel("Delivery location", { exact: true }).fill("100 Test Street (synthetic)");
  await page.getByLabel("Delivery postal code").fill("78701");
  const sampleCsv = await readFile((await sample.path())!, "utf8");
  expect(sampleCsv.trim().split("\n")).toHaveLength(4);
  await page.getByLabel("Takeoff file").setInputFiles({ name: "synthetic.csv", mimeType: "text/csv", buffer: Buffer.from(
    sampleCsv + (unknown ? "X-01,Unclassified widget,Unknown,2,EA,\n" : ""),
  ) });
  await page.getByRole("button", { name: "Start sourcing" }).click();
  await page.waitForURL(/\/sourcing\/[0-9a-f-]{36}$/);
}

for (const javaScriptEnabled of [true, false]) {
  test(`contractor upload to recommendation and timed replay (JavaScript ${javaScriptEnabled ? "on" : "off"})`, async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled });
    const page = await context.newPage();
    await upload(page);
    const runUrl = page.url();
    if (javaScriptEnabled) {
      await page.getByRole("button", { name: "Review 6 RFQs" }).click();
    } else {
      await page.getByRole("link", { name: "Open the basic sourcing view" }).click();
    }
    const waitForBackground = async (name: string) => {
      await expect(async () => {
        if (!javaScriptEnabled) await page.reload();
        await expect(page.getByRole("heading", { name, exact: true })).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 40_000, intervals: [1500] });
    };
    await waitForBackground("One batch approval");
    const batch = javaScriptEnabled
      ? page.getByRole("dialog", { name: "One batch approval" })
      : page.locator("section").filter({ has: page.getByRole("heading", { name: "One batch approval", exact: true }) });
    // Three lots (wire, lighting, devices), two invited suppliers each; every request carries only its own lot.
    const lots = [
      { line: "Demo copper conductor 12 AWG", spec: "UL 83", vendors: ["cedar", "maple"] },
      { line: "Demo panel luminaire 2x4", spec: "4000K", vendors: ["aspen", "willow"] },
      { line: "Demo outlet device 20A", spec: "NEMA 5-20R", vendors: ["hazel", "rowan"] },
    ];
    await expect(batch.locator("pre")).toHaveCount(6);
    for (const lot of lots) {
      for (const vendor of lot.vendors) {
        const request = batch.locator("details").filter({ hasText: `rfq@${vendor}-demo.example` });
        await expect(request).toHaveCount(1);
        await expect(request.locator("pre")).toContainText(lot.line);
        await expect(request.locator("pre")).toContainText(lot.spec);
        for (const other of lots.filter((l) => l !== lot)) await expect(request.locator("pre")).not.toContainText(other.line);
      }
    }
    await page.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
    await batch.getByRole("button", { name: javaScriptEnabled ? "Approve 6 synthetic RFQs" : "Approve synthetic RFQ batch" }).click();
    if (javaScriptEnabled) {
      const receipt = page.getByRole("dialog", { name: "Approval recorded" });
      await expect(receipt.getByRole("status")).toContainText("6 RFQs were queued");
      await receipt.getByRole("button", { name: "Continue to run" }).click();
      await expect(page.getByRole("button", { name: "View approval" })).toBeVisible();
    }
    await waitForBackground("Approved batch");
    await expect(page.getByRole("button", { name: "Approve synthetic RFQ batch" })).toHaveCount(0);
    await waitForBackground("Recommendation · version 1");
    await expect(page.getByText(/Local synthetic workspace/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "What Pier has done" })).toBeVisible();
    const progress = page.locator("section").filter({ has: page.getByRole("heading", { name: "What Pier has done", exact: true }) });
    await expect(progress).toContainText("You approved the exact RFQ batch.");
    await expect(progress).toContainText("Pier finished dispatching the approved requests.");
    await expect(progress).toContainText("Pier issued a recommendation from the available quote evidence.");
    await expect(progress).not.toContainText(/batch_approved|dispatch_complete|sourcing\.recommendation_issued/);
    // When ready, the recommendation leads and the approved messages collapse into history.
    const headings = await page.getByRole("heading").allTextContents();
    expect(headings).toContain("Recommendation · version 1");
    expect(headings).toContain("What Pier has done");
    expect(headings).toContain("Approved batch");
    expect(headings.indexOf("Recommendation · version 1")).toBeLessThan(headings.indexOf("What Pier has done"));
    expect(headings.indexOf("Recommendation · version 1")).toBeLessThan(headings.indexOf("Approved batch"));
    const approvedBatch = page.locator("section").filter({ has: page.getByRole("heading", { name: "Approved batch", exact: true }) });
    await expect(approvedBatch.locator("details[open]")).toHaveCount(0);
    await expect(approvedBatch.locator("pre").first()).toBeHidden();
    await expect(page.getByText("No exceptions currently need you.")).toBeVisible();
    await expect(page.getByText("Definitive recommendation", { exact: true })).toBeVisible();
    await expect(page.getByText(/^Landed cost: \$?223\.00( USD)? · 3 suppliers/)).toBeVisible();
    const approved = page.getByRole("list").filter({ hasText: "rfq@rowan-demo.example" }).first();
    for (const vendor of ["cedar", "maple", "aspen", "willow", "hazel", "rowan"]) await expect(approved).toContainText(`rfq@${vendor}-demo.example`);
    for (const selected of ["Cedar Electrical (synthetic)", "Aspen Electrical (synthetic)", "Hazel Electrical (synthetic)"]) {
      await expect(page.getByRole("heading", { name: selected }).first()).toBeVisible();
    }
    const source = page.getByRole("link", { name: "Quote revision 1" }).first();
    await expect(source).toBeVisible();
    const evidence = await context.newPage();
    await evidence.goto(new URL((await source.getAttribute("href"))!, page.url()).href);
    await expect(evidence.getByRole("heading", { name: /Quote/ }).first()).toBeVisible();
    await evidence.close();
    for (const name of [/award/i, /purchase/i, /negotia/i, /live send/i]) {
      await expect(page.getByRole("button", { name })).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Finish review" }).click();
    await expect(page.getByText("Review recorded. No commitment has been made.")).toBeVisible();
    const humanReplay = page.locator("section").filter({ has: page.getByRole("heading", { name: "Human replay", exact: true }) });
    if (!javaScriptEnabled) {
      await expect(humanReplay).toContainText("3 human touchpoints · total hands-on time not measured.");
      await expect(humanReplay).not.toContainText("0 seconds measured");
    }
    const response = await page.request.get(`${runUrl}/replay`);
    expect(response.status()).toBe(200);
    const replay = await response.json();
    expect(replay.touchpoints.map((t: { kind: string }) => t.kind)).toEqual(["upload", "batch_approval", "recommendation_review"]);
    for (const t of replay.touchpoints) {
      if (javaScriptEnabled) expect(t.active_ms).toBeGreaterThan(0);
      else expect(t.active_ms).toBeNull();
    }
    expect(replay.recommendations).toHaveLength(1);
    await page.reload();
    expect((await (await page.request.get(`${runUrl}/replay`)).json()).touchpoints).toHaveLength(3);
    await context.addCookies([{ name: "pier_local_identity", value: `${sam.userId}:${sam.orgId}`, url: E2E_ORIGIN }]);
    const missing = await page.goto(runUrl);
    expect(missing?.status()).toBe(404);
    await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
    await expect(page.getByText("This page does not exist, or you do not have access to it.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Back to projects", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recommendation · version 1" })).toHaveCount(0);
    expect((await page.request.get(`${runUrl}/replay`)).status()).toBe(404);
    await context.close();
  });
}

test("scopes unknown material exceptions and preserves failed upload details", async ({ page }) => {
  await page.goto("/sourcing");
  await page.getByLabel("Job reference").fill("KEEP-MY-JOB");
  await page.getByRole("button", { name: "Start sourcing" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Choose a CSV file" })).toBeVisible();
  await expect(page.getByLabel("Job reference")).toHaveValue("KEEP-MY-JOB");
  await upload(page, true);
  await expect(page.getByText(/Takeoff row 5: Unclassified widget/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Review 6 RFQs" }).click();
  const batch = page.getByRole("dialog", { name: "One batch approval" });
  await expect(batch.getByText("Not in this batch")).toBeVisible();
  const exactMessages = await batch.locator("pre").allTextContents();
  expect(exactMessages).toHaveLength(6);
  expect(exactMessages.every((body) => !body.includes("Unclassified widget"))).toBe(true);
  await batch.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
  await batch.getByRole("button", { name: "Approve 6 synthetic RFQs" }).click();
  await page.getByRole("dialog", { name: "Approval recorded" }).getByRole("button", { name: "Continue to run" }).click();
  const progress = page.locator("section").filter({ has: page.getByRole("heading", { name: "What Pier has done", exact: true }) });
  await expect(async () => {
    await page.reload();
    await expect(progress.getByText("quote received")).toHaveCount(6, { timeout: 1000 });
  }).toPass({ timeout: 40_000, intervals: [1500] });
  // Every approved supplier has replied: the page leads with the real blocker, not supplier waiting.
  const status = page.getByRole("region", { name: "Run status", exact: true });
  await expect(status).toContainText("1 takeoff row cannot be sourced");
  await expect(status).toContainText("Takeoff row 5: Unclassified widget");
  await expect(status).toContainText("6 of 6 approved suppliers have replied.");
  await expect(status).toContainText("Pier issued a provisional gap report without waiting for the deadline. It does not include a ranked plan.");
  await expect(status).not.toContainText("provisional result for the covered scope");
  await expect(page.getByRole("heading", { name: "Recommendation · version 1", exact: true })).toBeVisible();
  await expect(page.getByText("Definitive recommendation", { exact: true })).toHaveCount(0);
  await expect(status).not.toContainText("Waiting for supplier replies");
  await expect(page.getByText(/Review the missing evidence with your team/)).toHaveCount(0);
});
