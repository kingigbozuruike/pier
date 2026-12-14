import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const DESKTOP = { width: 1440, height: 1000 };
const MOBILE = { width: 390, height: 844 };

async function checkThemes(page: Page, state: string, screenshots = process.env.PIER_RFQ_SCREENSHOTS_DIR) {
  for (const viewport of [DESKTOP, MOBILE]) {
    await page.setViewportSize(viewport);
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
      if (screenshots) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({
          path: join(screenshots, `${state}-${viewport.width}-${theme}.png`),
          fullPage: true,
          style: "nextjs-portal { display: none !important; }",
        });
      }
    }
  }
  await page.setViewportSize(DESKTOP);
}

test("saves, finalises and records an external RFQ, then keeps replies with the sent revision", async ({ page, context }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(DESKTOP);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const project = `Riverside improvements (synthetic) ${randomUUID().slice(0, 6)}`;
  await page.goto("/");
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Project name").fill(project);
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: project })).toBeVisible();
  await page.getByRole("button", { name: "New package" }).click();
  await page.getByLabel("Package name").fill("Level 1 reinforcement");
  await page.getByRole("button", { name: "Create package" }).click();
  await expect(page.getByRole("heading", { name: "Level 1 reinforcement" })).toBeVisible();
  const packageUrl = page.url();
  await page.getByLabel("Currency").selectOption("USD");
  await page.getByLabel("Delivery basis").selectOption("delivered_to_site");
  await page.getByLabel("Delivery location").fill("Gate 2, Riverside Drive");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByText("Details saved")).toBeVisible();
  await page.getByLabel("Takeoff file").setInputFiles({
    name: "reinforcement-synthetic.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Item,Description,Spec,Qty,UOM\nA-101,Rebar #5 Grade 60,ASTM A615,1200,LF\n"),
  });
  await page.getByRole("button", { name: "Upload takeoff" }).click();
  await expect(page).toHaveURL(/\/imports\/[^/?]+/);
  const importUrl = page.url();
  await page.getByRole("button", { name: "Add 1 line to the package" }).click();
  await expect(page).toHaveURL(/\/packages\/[^/]+\?added=1&/);
  const artifactHref = (await page.getByRole("link", { name: "Download original" }).getAttribute("href"))!;
  const reviewScope = async () => {
    await page.getByRole("checkbox", { name: /I have checked the lines in scope/ }).check();
    await page.getByRole("button", { name: "Review and lock scope" }).click();
    await expect(page.getByText("Scope reviewed and locked")).toBeVisible();
  };
  await reviewScope();
  const appearance = page.getByRole("complementary", { name: "Workspace" }).getByRole("combobox", { name: "Appearance" });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await appearance.selectOption("dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 22, 25)");
  await page.getByRole("button", { name: "Start RFQ draft" }).click();
  const supplier = page.getByLabel("Add a supplier to quote this package");
  await expect(supplier).toHaveAttribute("aria-invalid", "true");
  await expect(supplier).toHaveAccessibleDescription("Choose a supplier from the list");
  await expect(page.getByRole("alert").filter({ hasText: "Choose a supplier from the list" })).toBeVisible();
  await page.getByLabel("Add a supplier to quote this package").selectOption({ label: "Cascade Rebar Supply (synthetic)" });
  await page.getByRole("button", { name: "Start RFQ draft" }).click();
  await expect(page.getByRole("heading", { name: /RFQ for Cascade/ })).toBeVisible();
  const rfqUrl = page.url();
  await expect(appearance).toHaveValue("dark");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(16, 22, 25)");
  await appearance.selectOption("system");
  await expect(page.getByRole("button", { name: "Finalise wording" })).toBeDisabled();
  await checkThemes(page, "blocked-draft");

  const staleTab = await context.newPage();
  await staleTab.goto(rfqUrl);
  await expect(staleTab.getByRole("button", { name: "Save draft" })).toBeVisible();
  const note = page.getByLabel("Note to this supplier");
  await note.fill("Please include mill certificates with delivery.");
  await page.getByLabel("Need-by date").fill("2027-02-15");
  const wording = page.getByLabel("RFQ text", { exact: true });
  await expect(wording).toBeHidden();
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved" })).toBeVisible();
  await expect(wording).toContainText("Please include mill certificates with delivery.");
  await staleTab.getByRole("button", { name: "Save draft" }).click();
  await expect(staleTab.getByRole("alert").getByRole("link", { name: "Reload" })).toBeVisible();
  await staleTab.close();

  const formY = (await page.getByRole("heading", { name: /Draft request/ }).boundingBox())!.y;
  const preview = page.getByRole("heading", { name: /Saved preview/ });
  expect((await preview.boundingBox())!.y).toBe(formY);
  const requestLines = page.getByRole("region", { name: "Request line items" });
  await requestLines.focus();
  await page.keyboard.press("Tab");
  const requestLine = requestLines.getByRole("checkbox");
  await expect(requestLine).toBeFocused();
  await expect(requestLine).toHaveCSS("outline-width", "2px");
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 1000 });
    expect((await preview.boundingBox())!.y).toBeGreaterThan(formY);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await checkThemes(page, "draft");
  await page.goto(packageUrl);
  await page.getByRole("button", { name: "Start a new revision" }).click();
  await reviewScope();
  await page.goto(rfqUrl);
  await expect(page.getByText("The package scope is now at revision 2")).toBeVisible();
  await expect(page.getByRole("button", { name: "Finalise wording" })).toBeEnabled();
  await checkThemes(page, "stale-scope");
  await page.getByRole("button", { name: "Update to scope revision 2" }).click();
  await expect(page.getByText("The package scope is now at revision 2")).toBeHidden();
  await expect(wording).toContainText("Please include mill certificates with delivery.");

  const saved = await wording.textContent();
  await page.getByRole("button", { name: "Finalise wording" }).click();
  await expect(page.getByRole("heading", { name: "Exact wording" })).toBeVisible();
  const download = new URL((await page.getByRole("link", { name: "Download .txt" }).getAttribute("href"))!, rfqUrl).href;
  const response = await page.request.get(download);
  expect(response.ok()).toBeTruthy();
  expect(response.headers()["content-type"]).toBe("text/plain; charset=utf-8");
  expect(await response.body()).toEqual(Buffer.from(saved!));
  expect(await wording.textContent()).toBe(saved);
  await page.getByRole("button", { name: "Copy text" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied." })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(saved);
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByLabel("When did you send it?")).toHaveAccessibleDescription("Enter the date and time you sent it");
  await checkThemes(page, "finalised");
  await page.getByRole("button", { name: "Just now" }).click();
  await page.getByRole("checkbox", { name: /I sent this exact wording to Priya Nair/ }).check();
  await page.getByRole("button", { name: "Mark as sent" }).click();
  await expect(page.getByText("Marked as sent by the buyer")).toBeVisible();
  await expect(page.getByText("Awaiting reply")).toBeVisible();
  await checkThemes(page, "awaiting-reply");

  const reply = page.getByRole("form", { name: "Record a reply" });
  await page.getByRole("link", { name: "Supplier replies" }).click();
  await expect(page).toHaveURL(/#supplier-replies$/);
  await expect(reply.getByRole("heading")).toBeInViewport();
  const status = reply.getByLabel("What did the supplier reply?");
  for (const [value, label] of [["declined", "Declined"], ["no_bid", "No bid"]] as const) {
    await status.selectOption(value);
    await expect(reply.getByRole("group", { name: "Where does the quote come from?" })).toBeHidden();
    await reply.getByRole("button", { name: "Just now" }).click();
    await reply.getByRole("button", { name: "Record reply", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: label })).toBeVisible();
  }
  await status.selectOption("received");
  await page.setViewportSize({ width: 1280, height: 900 });
  await reply.getByRole("button", { name: "Just now" }).click();
  const timestamp = reply.getByLabel("When did they reply?");
  await expect(timestamp).toHaveValue(/T\d{2}:\d{2}$/);
  expect((await timestamp.boundingBox())!.width).toBeGreaterThanOrEqual(208);
  const screenshots = process.env.PIER_RFQ_SCREENSHOTS_DIR;
  if (screenshots) {
    await reply.screenshot({
      path: join(screenshots, "reply-timestamp-1280-dark.png"),
      style: "nextjs-portal { display: none !important; }",
    });
  }
  await page.setViewportSize(DESKTOP);
  await reply.getByRole("radio", { name: /Text pasted/ }).check();
  const pasted = reply.getByLabel("Pasted text");
  await reply.getByRole("button", { name: "Record reply and enter quote" }).click();
  await expect(pasted).toHaveAccessibleDescription(/Paste the part of the supplier/);
  await pasted.fill("Synthetic quotation: 1200 LF of Grade 60 rebar at $2.50/LF.");
  await checkThemes(page, "record-reply");
  await reply.getByRole("button", { name: "Record reply and enter quote" }).click();
  await expect(page.getByLabel("Pasted text from the supplier")).toContainText("$2.50/LF");
  const quoteUrl = page.url();
  const quoteScreenshots = process.env.PIER_QUOTE_SCREENSHOTS_DIR;
  await expect(page.getByRole("button", { name: "Send for review" })).toBeDisabled();
  await page.getByRole("navigation", { name: "On this quote" }).getByRole("link", { name: "Evidence" }).click();
  await expect(page).toHaveURL(/#quote-evidence$/);
  await expect(page.getByLabel("Pasted text from the supplier")).toBeInViewport();
  await page.getByRole("button", { name: "Start with one row per requested line" }).click();
  const firstLine = page.getByRole("group", { name: "Line 1", exact: true });
  await firstLine.getByLabel("Line total stated").fill("3010");
  const freight = page.getByLabel("Freight", { exact: true });
  await freight.selectOption("known");
  await page.getByRole("button", { name: "Save quote" }).click();
  const price = firstLine.getByLabel("Unit price", { exact: true });
  await expect(price).toHaveAccessibleDescription("Enter the unit price quoted");
  await expect(page.getByLabel("Freight amount")).toHaveAccessibleDescription("Enter the amount stated, or 0 if the quote says there is none");
  await expect(firstLine.getByLabel("Line total stated")).toHaveValue("3010");
  await freight.selectOption("unknown");
  await page.getByLabel("Unit price", { exact: true }).fill("2.50");
  await firstLine.getByLabel("Substitution", { exact: true }).selectOption("pending");
  await page.getByRole("button", { name: "Add a line" }).click();
  const secondLine = page.getByRole("group", { name: "Line 2", exact: true });
  await secondLine.getByLabel("Description as quoted").fill("Optional tie wire");
  await secondLine.getByLabel("Qty", { exact: true }).fill("1");
  await secondLine.getByLabel("Unit", { exact: true }).fill("EA");
  await secondLine.getByLabel("Unit price", { exact: true }).fill("10");
  await secondLine.getByLabel("This line").selectOption("unmatched");
  await page.getByRole("button", { name: "Save quote" }).click();
  await expect(page.getByText(/Line 1: the quote states 3010/)).toBeVisible();
  await checkThemes(page, "quote-entry", quoteScreenshots);

  await page.getByRole("button", { name: "Send for review" }).click();
  const quoteLines = page.getByRole("region", { name: "Quoted lines" });
  await expect(quoteLines.getByText("Substitute, not decided")).toBeVisible();
  await expect(quoteLines.getByText("Not requested")).toBeVisible();
  await expect(quoteLines.getByRole("cell", { name: "3000.00", exact: true })).toBeVisible();
  await expect(quoteLines.getByRole("cell", { name: "3010 Differs" })).toBeVisible();
  await checkThemes(page, "quote-review", quoteScreenshots);

  await page.goto("/design-system");
  await appearance.selectOption("dark");
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto(quoteUrl);
  const review = page.locator("section.card").filter({ has: page.getByRole("heading", { name: "Review", exact: true }) });
  await expect(review).toHaveCSS("background-color", "rgb(24, 33, 38)");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(appearance).toHaveValue("dark");
  for (const [theme, outline] of [["light", "rgb(20, 99, 110)"], ["dark", "rgb(128, 225, 210)"]] as const) {
    await appearance.selectOption(theme);
    await quoteLines.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(quoteLines).toBeFocused();
    await expect(quoteLines).toHaveCSS("outline-style", "solid");
    await expect(quoteLines).toHaveCSS("outline-width", "2px");
    await expect(quoteLines).toHaveCSS("outline-color", outline);
  }
  const confirmation = review.getByRole("checkbox", { name: /I checked these values/ });
  const markReviewed = review.getByRole("button", { name: "Mark as reviewed" });
  await markReviewed.click();
  await expect(confirmation).toHaveAccessibleDescription("Confirm that you checked the values against the evidence");
  const discrepancies = review.getByRole("checkbox", { name: /I have seen the differences/ });
  await expect(discrepancies).toHaveAccessibleDescription("Confirm that you have seen the differences between quoted and computed amounts");
  if (screenshots) {
    await review.screenshot({
      path: join(screenshots, "quote-review-dark.png"),
      style: "nextjs-portal { display: none !important; }",
    });
  }
  await confirmation.check();
  await markReviewed.click();
  await expect(confirmation).not.toHaveAttribute("aria-invalid", "true");
  await expect(discrepancies).toHaveAccessibleDescription("Confirm that you have seen the differences between quoted and computed amounts");
  await expect(confirmation).toBeChecked();

  await confirmation.uncheck();
  await discrepancies.check();
  await markReviewed.click();
  await expect(confirmation).toHaveAccessibleDescription("Confirm that you checked the values against the evidence");
  await expect(discrepancies).not.toHaveAttribute("aria-invalid", "true");
  await expect(discrepancies).toBeChecked();

  await confirmation.check();
  await discrepancies.check();
  await markReviewed.click();
  await expect(page.getByText("Reviewed and locked")).toBeVisible();

  await page.goto("/design-system");
  await appearance.selectOption("system");
  await page.goto(rfqUrl);
  await expect(page.getByRole("link", { name: /Quote revision 1.*Reviewed/ })).toBeVisible();
  await checkThemes(page, "reply-history");
  await page.getByRole("button", { name: "Start a new revision" }).click();
  await expect(page.getByRole("heading", { name: /Draft request/ })).toBeVisible();
  await page.getByRole("navigation", { name: "Earlier RFQ revisions" }).getByRole("link", { name: /rev 1/ }).click();
  await expect(page.getByText("You are viewing revision 1")).toBeVisible();
  expect(await wording.textContent()).toBe(saved);
  await expect(reply).toBeHidden();
  await checkThemes(page, "historical");

  await page.getByRole("combobox", { name: "Synthetic buyer" }).selectOption({ label: "Sam Okafor · Southgate Construction (synthetic)" });
  await expect(page.getByRole("complementary", { name: "Workspace" }).getByText("Sam Okafor", { exact: true })).toBeVisible();
  const inaccessibleRfq = await page.goto(rfqUrl);
  expect(inaccessibleRfq?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  for (const url of [packageUrl, importUrl, quoteUrl]) {
    expect((await page.request.get(url)).status(), url).toBe(404);
  }
  expect((await page.request.get(download)).status()).toBe(404);
  expect((await page.request.get(new URL(artifactHref, packageUrl).href)).status()).toBe(404);
});
