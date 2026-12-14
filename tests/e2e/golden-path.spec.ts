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

async function sendRfq(page: Page, packageUrl: string, supplier: string) {
  await page.goto(packageUrl);
  await page.getByLabel("Add a supplier to quote this package").selectOption({ label: supplier });
  await page.getByRole("button", { name: "Start RFQ draft" }).click();
  await page.waitForURL(/\/rfqs\/[0-9a-f-]{36}/);
  await page.getByRole("button", { name: "Finalise wording" }).click();
  await justNow(page, "#sentAtLocal");
  await page.getByRole("checkbox", { name: /I sent this exact wording to/ }).check();
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByRole("heading", { name: "Supplier replies" })).toBeVisible();
  return page.url().split("?")[0]!;
}

async function recordQuote(page: Page, rfqUrl: string, unitPrice: string, freight: string | null) {
  await page.goto(rfqUrl);
  await justNow(page, "#reply-at");
  await page.getByLabel("Told to me directly, for example by phone").check();
  await page.locator("[id$='-ref']").fill("Synthetic phone call with the supplier's desk");
  await page.getByRole("button", { name: "Record reply and enter quote" }).click();
  await page.waitForURL(/\/quotes\/[0-9a-f-]{36}/);

  await page.getByLabel("Valid until").fill("2099-01-31");
  await page.getByLabel("Tax basis").selectOption("exclusive");
  await page.getByRole("button", { name: "Start with one row per requested line" }).click();
  for (const input of await page.getByLabel("Unit price", { exact: true }).all()) await input.fill(unitPrice);
  if (freight !== null) {
    await page.locator("#q-freightStatus").selectOption("known");
    await page.locator("#q-freightAmount").fill(freight);
  }
  for (const key of ["tax", "fees", "discount"]) await page.locator(`#q-${key}Status`).selectOption("not_applicable");
  await page.locator("#q-leadTimeDays").fill("14");
  await page.locator("#q-leadTimeTrigger").selectOption("after_order");
  await page.getByRole("button", { name: "Save quote" }).click();
  await expect(page.getByText("Quote saved")).toBeVisible();
  await page.getByRole("button", { name: "Send for review" }).click();
  await page.getByLabel("I checked these values against the supplier's quote.").check();
  await page.getByRole("button", { name: "Mark as reviewed" }).click();
  await expect(page.getByText("Reviewed and locked", { exact: true })).toBeVisible();
}

async function checkComparisonThemes(page: Page, screen: string) {
  const header = page.getByRole("table", { name: "Suppliers side by side" }).getByRole("row").first();
  const desktop = page.viewportSize()!;
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  const rail = page.getByRole("complementary", { name: "Workspace" });
  for (const layout of ["desktop", "phone"] as const) {
    const phone = layout === "phone";
    await page.setViewportSize(phone ? { width: 390, height: 844 } : desktop);
    for (const [theme, background] of [["light", "rgb(238, 242, 245)"], ["dark", "rgb(20, 28, 32)"]] as const) {
      if (phone) await page.getByRole("button", { name: "Open navigation" }).click();
      await (phone ? drawer : rail).getByRole("combobox", { name: "Appearance" }).selectOption(theme);
      if (phone) await drawer.getByRole("button", { name: "Close navigation" }).click();
      await expect(header).toHaveCSS("background-color", background);
      if (screen === "comparison") {
        const selectedCard = page.locator("label").filter({ has: page.getByRole("radio", { checked: true }) });
        await expect(selectedCard).toHaveCSS("background-color", theme === "light" ? "rgb(221, 237, 234)" : "rgb(28, 57, 54)");
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(phone ? 390 : desktop.width);
      if (phone) {
        for (const name of ["Suppliers side by side", "Line coverage"]) {
          const region = page.getByRole("region", { name });
          await expect(region).toHaveAttribute("tabindex", "0");
          await region.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
          expect(await region.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
          const firstHeader = region.getByRole("columnheader").first();
          expect((await firstHeader.boundingBox())!.x).toBeCloseTo((await region.boundingBox())!.x, 0);
          await region.evaluate((element) => { element.scrollLeft = 0; });
        }
      }
      if (process.env.PIER_SCREENSHOT_DIR) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({
          path: join(process.env.PIER_SCREENSHOT_DIR, `${screen}-${layout}-${theme}.png`),
          fullPage: true,
          style: "nextjs-portal { display: none }",
        });
      }
    }
  }
  await page.setViewportSize(desktop);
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

  await page.goto(packageUrl);
  await page.getByRole("navigation", { name: "Package sections" }).getByRole("link", { name: "Quote comparison" }).click();
  await expect(page).toHaveURL(/#quote-comparison$/);
  await page.getByRole("link", { name: "Compare quotes" }).click();
  await expect(page.getByRole("heading", { name: "Compare quotes" })).toBeVisible();
  await expect(page.getByText("Ironline Building Materials (synthetic) has the lowest landed total, at 2112.75 USD.")).toBeVisible();
  await expect(page.getByText("Not stated: freight. An unknown amount is not treated as zero.", { exact: true })).toBeVisible();
  await expect(page.getByText("Lowest landed total", { exact: true })).toHaveCount(1);
  await page.getByLabel(/Recommend Ironline/).check();
  await checkComparisonThemes(page, "comparison");
  await page.reload();

  // Nothing on the page can send, order or award.
  for (const name of [/send/i, /order/i, /award/i, /purchase/i, /email/i]) {
    await expect(page.getByRole("button", { name })).toHaveCount(0);
    await expect(page.getByRole("link", { name })).toHaveCount(0);
  }

  await page.getByRole("button", { name: "Record decision" }).click();
  await expect(page.getByText("Choose a supplier, or record that the evidence is insufficient")).toBeVisible();
  await page.getByLabel(/Recommend Ironline/).check();
  await page.getByLabel("Reasons").fill("Lowest landed total with the same lead time.");
  await page.getByRole("button", { name: "Record decision" }).click();
  await page.waitForURL(/\/comparison\/[0-9a-f-]{36}/);
  const snapshotUrl = page.url().split("?")[0]!;
  await expect(page.getByText("Decision recorded")).toBeVisible();
  await expect(page.getByText("Supplier chosen: Ironline Building Materials (synthetic)")).toBeVisible();
  await expect(page.getByText("Internal only — not an award or purchase order.")).toBeVisible();
  await checkComparisonThemes(page, "recorded-decision");

  const download = async () => {
    const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download internal export (CSV)" }).click()]);
    expect(file.suggestedFilename()).toMatch(/^comparison-golden-path-.*-internal\.csv$/);
    return readFileSync(await file.path(), "utf8");
  };
  const csv = await download();
  expect(csv.split("\r\n")[0]).toBe('\uFEFF"Internal only — not an award or purchase order"');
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
  await expect(page.getByText("Summit Concrete Accessories (synthetic) has the lowest landed total, at 1408.50 USD.")).toBeVisible();
  await page.goto(snapshotUrl);
  await expect(page.getByText("This decision is out of date")).toBeVisible();
  await expect(page.getByText("Summit Concrete Accessories (synthetic): a different quote revision has been reviewed since.")).toBeVisible();
  await expect(page.getByText("Ironline Building Materials (synthetic) has the lowest landed total, at 2112.75 USD.")).toBeVisible();
  expect(await download()).toBe(csv);

  // Another organisation cannot see the decision or its export.
  const rail = page.getByRole("complementary", { name: "Workspace" });
  await rail.getByRole("combobox", { name: "Synthetic buyer" }).selectOption({ label: "Sam Okafor · Southgate Construction (synthetic)" });
  await expect(rail.getByRole("link", { name: /Pier/ })).toContainText("Southgate Construction (synthetic)");
  await page.goto(snapshotUrl);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  expect((await page.request.get(`${snapshotUrl}/download`)).status()).toBe(404);
});
