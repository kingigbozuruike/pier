import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * One package, three RFQs, three replies, a reviewed comparison, a recorded decision and its internal export.
 * Synthetic data only: the seeded Northbank buyer and its three invented suppliers.
 */
const SUPPLIERS = ["Cascade Rebar Supply (synthetic)", "Ironline Building Materials (synthetic)", "Summit Concrete Accessories (synthetic)"];

/** Clicks "Just now" until the page has hydrated and the time is filled in. */
async function justNow(page: Page, field: string) {
  const input = page.locator(field);
  for (let attempt = 0; attempt < 60 && (await input.inputValue()) === ""; attempt++) {
    await page.getByRole("button", { name: "Just now" }).click();
    await page.waitForTimeout(250);
  }
  await expect(input).not.toHaveValue("");
}

async function sendRfq(page: Page, packageUrl: string, supplier: string, draft?: { needBy: string; omitLine?: number }) {
  await page.goto(packageUrl);
  await page.getByLabel("Add a supplier to quote this package").selectOption({ label: supplier });
  await page.getByRole("button", { name: "Start RFQ draft" }).click();
  await page.waitForURL(/\/rfqs\/[0-9a-f-]{36}/);
  if (draft) {
    await page.getByLabel("Need-by date").fill(draft.needBy);
    if (draft.omitLine !== undefined) {
      await page.getByRole("checkbox", { name: new RegExp(`^Request line ${draft.omitLine}:`) }).uncheck();
    }
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved")).toBeVisible();
  }
  await page.getByRole("button", { name: "Finalise wording" }).click();
  await justNow(page, "#sentAtLocal");
  await page.getByRole("checkbox", { name: /I sent this exact wording to/ }).check();
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByRole("heading", { name: "Supplier replies" })).toBeVisible();
  return page.url().split("?")[0]!;
}

async function recordQuote(page: Page, rfqUrl: string, unitPrice: string, freight: string | null, leadDays = "14", revise = false) {
  await page.goto(rfqUrl);
  await justNow(page, "#reply-at");
  await page.getByLabel("Told to me directly, for example by phone").check();
  await page.locator("[id$='-ref']").fill("Synthetic phone call with the supplier's desk");
  if (revise) await page.getByLabel(/Start from the values/).check();
  await page.getByRole("button", { name: "Record reply and enter quote" }).click();
  await page.waitForURL(/\/quotes\/[0-9a-f-]{36}/);

  await page.getByLabel("Valid until").fill("2099-01-31");
  await page.getByLabel("Tax basis").selectOption("exclusive");
  if (!revise) await page.getByRole("button", { name: "Start with one row per requested line" }).click();
  for (const input of await page.getByLabel("Unit price", { exact: true }).all()) await input.fill(unitPrice);
  for (const input of await page.getByLabel("Where in the quote").all()) await input.fill("Synthetic quote, page 1");
  if (freight !== null) {
    await page.locator("#q-freightStatus").selectOption("known");
    await page.locator("#q-freightAmount").fill(freight);
  }
  for (const key of ["tax", "fees", "discount"]) await page.locator(`#q-${key}Status`).selectOption("not_applicable");
  await page.locator("#q-leadTimeDays").fill(leadDays);
  await page.locator("#q-leadTimeTrigger").selectOption("after_order");
  await page.getByLabel("Where the lead time is stated").fill("Synthetic quote, page 2");
  await page.getByRole("button", { name: "Save quote" }).click();
  await expect(page.getByText("Quote saved")).toBeVisible();
  await page.getByRole("button", { name: "Send for review" }).click();
  await page.getByLabel("I checked these values against the supplier's quote.").check();
  await page.getByRole("button", { name: "Mark as reviewed" }).click();
  await expect(page.getByText("Reviewed and locked", { exact: true })).toBeVisible();
}

async function checkComparisonThemes(page: Page, screen: string) {
  const header = page.getByRole("table", { name: "Suppliers side by side" }).getByRole("row").first();
  const appearance = page.getByRole("complementary", { name: "Workspace" }).getByRole("combobox", { name: "Appearance" });
  for (const [theme, background] of [["light", "rgb(247, 248, 250)"], ["dark", "rgb(16, 22, 25)"]] as const) {
    await appearance.selectOption(theme);
    await expect(header).toHaveCSS("background-color", background);
    if (process.env.PIER_SCREENSHOT_DIR) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: join(process.env.PIER_SCREENSHOT_DIR, `${screen}-${theme}.png`),
        fullPage: true,
        style: "nextjs-portal { display: none }",
      });
    }
  }
}

test("takeoff to reviewed comparison, decision and internal export", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /Riverside/ }).first().click();
  await page.getByRole("button", { name: "New package" }).click();
  await page.getByLabel("Package name").fill(`Golden path ${Date.now()}`);
  await page.getByRole("button", { name: "Create package" }).click();
  await page.waitForURL(/\/packages\/[0-9a-f-]{36}/);
  const packageUrl = page.url().split("?")[0]!;

  await page.getByLabel("Takeoff file").setInputFiles("tests/fixtures/takeoff-synthetic.csv");
  await page.getByRole("button", { name: "Upload takeoff" }).click();
  await page.getByRole("button", { name: /^Add \d+ lines? to the package$/ }).click();
  await page.waitForURL(packageUrl + "**");
  await page.getByLabel("Need-by date").fill("2099-02-15");
  await page.getByLabel("Currency").selectOption("USD");
  await page.getByLabel("Delivery basis").selectOption("supplier_pickup");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.locator("input[name='okToSource']")).toBeEnabled();
  await page.locator("input[name='okToSource']").check();
  await page.getByRole("button", { name: "Review and lock scope" }).click();
  await expect(page.getByText("Scope reviewed and locked")).toBeVisible();

  const rfqs: string[] = [];
  for (const supplier of SUPPLIERS) rfqs.push(await sendRfq(page, packageUrl, supplier));
  // Cascade 2.00 a unit with freight; Ironline 1.50 a unit with freight; Summit cheapest but freight not stated.
  await recordQuote(page, rfqs[0]!, "2", "150");
  await recordQuote(page, rfqs[1]!, "1.5", "150");
  await recordQuote(page, rfqs[2]!, "1", null);

  const beforePreview = Date.now();
  await page.goto(packageUrl);
  await page.getByRole("navigation", { name: "Package sections" }).getByRole("link", { name: "Quote comparison" }).click();
  await expect(page).toHaveURL(/#quote-comparison$/);
  await page.getByRole("link", { name: "Compare quotes" }).click();
  await expect(page.getByRole("heading", { name: "Compare quotes" })).toBeVisible();
  await expect(page.getByRole("row", { name: /^Landed total/ }).getByText("2112.75", { exact: true })).toBeVisible();
  await expect(page.getByText("Not stated: freight. An unknown amount is not treated as zero.", { exact: true })).toBeVisible();
  await expect(page.getByText("Lowest landed total", { exact: true })).toHaveCount(0);
  const plan = page.getByRole("region", { name: "Package sourcing plan" });
  await expect(plan.getByText("Ranking is waiting on verified delivery commitments for the need-by date.")).toBeVisible();
  await expect(plan.getByRole("heading", { name: "Awaiting delivery commitments" })).toBeVisible();
  await expect(plan.getByRole("heading", { name: "Uncovered lines" })).toHaveCount(0);
  await checkComparisonThemes(page, "comparison");

  // Nothing on the page can send, order or award.
  for (const name of [/send/i, /order/i, /award/i, /purchase/i, /email/i]) {
    await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("link", { name })).toHaveCount(0);
  }

  await page.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Choose a supplier, or record that the evidence is insufficient")).toBeVisible();
  await page.getByLabel(/Choose Ironline/).check();
  await page.getByLabel("Why you are overriding the comparison").fill("Lowest landed total with the same lead time.");
  const beforeDecision = Date.now();
  await page.getByRole("button", { name: "Record decision" }).click();
  await page.waitForURL(/\/comparison\/[0-9a-f-]{36}/);
  const snapshotUrl = page.url().split("?")[0]!;
  await expect(page.getByText("Decision recorded")).toBeVisible();
  await expect(page.getByText("Supplier chosen as an override: Ironline Building Materials (synthetic)")).toBeVisible();
  await expect(page.getByText("Internal only — not an award or purchase order.")).toBeVisible();
  await checkComparisonThemes(page, "recorded-decision");

  const download = async () => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download internal export (CSV)" }).click()]);
    expect(file.suggestedFilename()).toMatch(/^comparison-golden-path-.*-internal\.csv$/);
    return readFileSync(await file.path(), "utf8");
  };
  const csv = await download();
  expect(csv.split("\r\n")[0]).toBe('\uFEFF"Internal only — not an award or purchase order"');
  const asOf = new Date(csv.match(/"Compared as of","([^"]+)"/)![1]!);
  expect(asOf.getTime()).toBeGreaterThanOrEqual(beforePreview);
  expect(asOf.getTime()).toBeLessThanOrEqual(beforeDecision);
  const displayedAsOf = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(asOf);
  await expect(page.getByText(`as of ${displayedAsOf} UTC`, { exact: false })).toBeVisible();
  expect(csv).toContain('"Chosen supplier","Ironline Building Materials (synthetic)"');
  expect(csv).toContain('"Comparable","2112.75"');

  // Summit confirms freight, which makes it the lowest. The recorded decision goes out of date but does not change.
  await page.goto(rfqs[2]!);
  await justNow(page, "#reply-at");
  await page.getByLabel("Told to me directly, for example by phone").check();
  await page.locator("[id$='-ref']").fill("Synthetic follow-up call confirming freight");
  await page.getByLabel(/Start from the values/).check();
  await page.getByRole("button", { name: "Record reply and enter quote" }).click();
  await page.waitForURL(/\/quotes\/[0-9a-f-]{36}/);
  await page.locator("#q-freightStatus").selectOption("known");
  await page.locator("#q-freightAmount").fill("100");
  await page.getByRole("button", { name: "Save quote" }).click();
  await expect(page.getByText("Quote saved")).toBeVisible();
  await page.getByRole("button", { name: "Send for review" }).click();
  await page.getByLabel("I checked these values against the supplier's quote.").check();
  await page.getByRole("button", { name: "Mark as reviewed" }).click();
  await expect(page.getByText("Reviewed and locked", { exact: true })).toBeVisible();

  await page.goto(`${packageUrl}/comparison`);
  await expect(page.getByText("The last recorded decision is out of date")).toBeVisible();
  await expect(page.getByRole("row", { name: /^Landed total/ }).getByText("1408.50", { exact: true })).toBeVisible();
  await page.goto(snapshotUrl);
  await expect(page.getByText("This decision is out of date")).toBeVisible();
  await expect(page.getByText("Summit Concrete Accessories (synthetic): a different quote revision has been reviewed since.")).toBeVisible();
  await expect(page.getByRole("row", { name: /^Landed total/ }).getByText("2112.75", { exact: true })).toBeVisible();
  expect(await download()).toBe(csv);

  // Another organisation cannot see the decision or its export.
  const rail = page.getByRole("complementary", { name: "Workspace" });
  await rail.getByRole("combobox", { name: "Synthetic buyer" }).selectOption({ label: "Sam Okafor · Southgate Construction (synthetic)" });
  await expect(rail.getByRole("link", { name: /Pier/ })).toContainText("Southgate Construction (synthetic)");
  await page.goto(snapshotUrl);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  expect((await page.request.get(`${snapshotUrl}/download`)).status()).toBe(404);
});

test("shows the split package plan and uncovered lines in live and saved comparisons", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /Riverside/ }).first().click();
  await page.getByLabel("Package name").fill(`Sourcing plan ${Date.now()}`);
  await page.getByRole("button", { name: "Create package" }).click();
  await page.waitForURL(/\/packages\/[0-9a-f-]{36}/);
  const packageUrl = page.url().split("?")[0]!;
  await page.getByLabel("Takeoff file").setInputFiles({
    name: "two-lots.csv", mimeType: "text/csv",
    buffer: Buffer.from("Item,Description,Spec,Qty,UOM\nW-1,Wire,As specified,2,EA\nD-1,Device,As specified,4,EA\n"),
  });
  await page.getByRole("button", { name: "Upload takeoff" }).click();
  await page.getByRole("button", { name: "Add 2 lines to the package" }).click();
  await page.waitForURL(packageUrl + "**");
  await page.getByLabel("Currency").selectOption("USD");
  await page.getByLabel("Delivery basis").selectOption("supplier_pickup");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.locator("input[name='okToSource']")).toBeEnabled();
  await page.locator("input[name='okToSource']").check();
  await page.getByRole("button", { name: "Review and lock scope" }).click();
  await expect(page.getByText("Scope reviewed and locked")).toBeVisible();

  const needBy = "2099-02-15";
  const cascade = await sendRfq(page, packageUrl, SUPPLIERS[0]!, { needBy, omitLine: 2 });
  await recordQuote(page, cascade, "50", "5");
  await page.goto(`${packageUrl}/comparison`);
  const panel = page.getByRole("region", { name: "Package sourcing plan" });
  const expectGap = async () => {
    await expect(panel.getByText("Not comparable — no definitive winner")).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Uncovered lines" })).toBeVisible();
    await expect(panel.getByText("Line 2: Device — 4 EA")).toBeVisible();
    await expect(panel.getByText(/landed cost/i)).toHaveCount(0);
  };
  const saveSnapshot = async () => {
    await page.getByLabel(/Not enough evidence to recommend anyone/).check();
    await page.getByLabel("Reasons").fill("Synthetic comparison for review only.");
    await page.getByRole("button", { name: "Record decision" }).click();
    await page.waitForURL(/\/comparison\/[0-9a-f-]{36}/);
    return page.url().split("?")[0]!;
  };
  await expectGap();
  const incompleteSnapshot = await saveSnapshot();
  await expectGap();

  const ironline = await sendRfq(page, packageUrl, SUPPLIERS[1]!, { needBy, omitLine: 1 });
  const summit = await sendRfq(page, packageUrl, SUPPLIERS[2]!, { needBy });
  await recordQuote(page, ironline, "25", "5");
  await recordQuote(page, summit, "35", "20", "7");
  await page.goto(`${packageUrl}/comparison`);
  const expectSplit = async () => {
    await expect(panel.getByText("Definitive recommendation")).toBeVisible();
    await expect(panel.getByText("Landed cost: 210.00 USD")).toBeVisible();
    for (const [supplier, line] of [[SUPPLIERS[0]!, "Line 1: Wire — 2 EA"], [SUPPLIERS[1]!, "Line 2: Device — 4 EA"]]) {
      const assignment = panel.getByRole("heading", { name: supplier, exact: true }).locator("..");
      await expect(assignment.getByText(`${line} · Source: Synthetic quote, page 1`)).toBeVisible();
      await expect(assignment.getByRole("link", { name: "Quote revision 1" })).toBeVisible();
      await expect(assignment.getByText("Fixed adjustments counted once: Freight: 5.00 USD")).toBeVisible();
    }
    await expect(panel.getByText(/Higher complete-plan cost \(230.00 USD\)/)).toBeVisible();
    await expect(panel.getByText(/Faster alternative:.*7 days after order.*20.00 USD more/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Per-supplier quote details" })).toBeVisible();
    await expect(page.getByText("One comparable offer — not a competitive result")).toHaveCount(0);
    await expect(page.getByText("Lowest landed total", { exact: true })).toHaveCount(0);
  };
  await expectSplit();
  const completeSnapshot = await saveSnapshot();
  await page.goto(completeSnapshot);
  await expectSplit();
  const manualDecision = page.locator("section").filter({ has: page.getByRole("heading", { name: "Manual single-supplier decision" }) });
  await expect(manualDecision.getByText("Insufficient evidence to choose")).toBeVisible();
  await page.goto(`${packageUrl}/comparison`);
  await expect(page.getByRole("link", { name: /Manual single-supplier decision: Insufficient evidence to choose/ }).first()).toBeVisible();
  await page.goto(incompleteSnapshot);
  await expectGap();

  // Summit revises its offer and becomes the definitive single-supplier recommendation.
  await recordQuote(page, summit, "33", "2", "7", true);
  await page.goto(`${packageUrl}/comparison`);
  await expect(panel.getByText("Landed cost: 200.00 USD")).toBeVisible();
  await page.getByLabel(/Choose Summit/).check();
  await page.getByLabel("Reasons", { exact: true }).fill("Matches the package recommendation.");
  await page.getByRole("button", { name: "Record decision" }).click();
  await page.waitForURL(/\/comparison\/[0-9a-f-]{36}/);
  await expect(page.getByText(`Supplier chosen: ${SUPPLIERS[2]}`, { exact: true })).toBeVisible();
});
