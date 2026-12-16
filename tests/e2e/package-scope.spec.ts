import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const PROJECT = "/projects/00000000-0000-4000-c000-000000000001";
const TAKEOFF = {
  name: "concrete-takeoff.csv",
  mimeType: "text/csv",
  buffer: Buffer.from("Item,Description,Spec,Quantity,Unit,Notes\nA01,Anchor bolt,M16,12,ea,Galvanized\nA01,Anchor bolt,M16,24,ea,Galvanized\nA02,Shim pack,Steel,invalid,ea,\n,,,,,\n"),
};

test.use({ reducedMotion: "reduce" });

async function checkLayouts(page: Page, screen: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    if (width === 390) {
      const issue = page.getByText(/^Quantity must be a plain positive number/);
      await expect(issue).toHaveCSS("white-space", "normal");
      await expect(issue).toHaveCSS("max-width", "160px");
    }
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator("body")).toHaveCSS("background-color", theme === "dark" ? "rgb(16, 22, 25)" : "rgb(247, 248, 250)");
      if (screen === "package-scope") {
        const selectedLine = page.getByRole("switch", { name: "Line 2 in scope" });
        await expect(selectedLine).toHaveCSS("background-color", theme === "dark" ? "rgb(28, 57, 54)" : "rgb(221, 237, 234)");
        await expect(selectedLine).toHaveCSS("color", theme === "dark" ? "rgb(128, 225, 210)" : "rgb(15, 88, 97)");
      }
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (process.env.PIER_SCREENSHOT_DIR) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({
          path: join(process.env.PIER_SCREENSHOT_DIR, `${screen}-${theme}-${width}.png`),
          fullPage: true,
          animations: "disabled",
          style: "nextjs-portal { display: none }",
        });
      }
    }
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
}

test("map a takeoff, retain excluded lines, and revisit the locked scope", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(PROJECT);
  const name = "Concrete accessories";
  await page.getByRole("button", { name: "New package" }).click();
  await page.getByLabel("Package name").fill(name);
  await page.getByRole("button", { name: "Create package" }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Add a takeoff" }).click();
  await expect(page).toHaveURL(/#takeoff-files$/);
  await expect(page.getByRole("button", { name: "Review and lock scope" })).toBeDisabled();
  await page.getByLabel("Takeoff file").setInputFiles(TAKEOFF);
  await page.getByRole("button", { name: "Upload takeoff" }).click();
  await expect(page.getByRole("heading", { name: "Import takeoff" })).toBeVisible();
  const importUrl = page.url();

  const commit = page.getByRole("button", { name: "Add 3 lines to the package" });
  const unit = page.getByRole("group", { name: "Required fields" }).getByLabel("Unit");
  await unit.selectOption("3");
  await expect(page.getByText("This column is already used for quantity")).toBeVisible();
  await expect(commit).toBeDisabled();
  await unit.selectOption("4");
  await expect(commit).toBeEnabled();
  await expect(page.getByRole("link", { name: "Download original" })).toHaveAttribute("href", /^\/artifacts\//);
  await expect(page.getByText("2 ready for scope", { exact: true })).toBeVisible();
  await expect(page.getByText("1 left out of scope", { exact: true })).toBeVisible();
  await expect(page.getByText("1 blank row skipped", { exact: true })).toBeVisible();
  await expect(page.getByText("2 look-alike rows", { exact: true })).toBeVisible();
  await expect(page.getByText("Look-alike · kept", { exact: true })).toHaveCount(2);
  await checkLayouts(page, "takeoff-import");
  await commit.click();

  const imported = page.getByRole("main").getByRole("status").filter({ hasText: "3 lines added from the takeoff" });
  await expect(imported.getByText("3 lines added from the takeoff")).toBeVisible();
  await expect(imported).toContainText("1 needs attention and was left out of scope.");
  await expect(page.getByRole("switch", { name: "Line 3 in scope" })).toBeDisabled();
  await expect(page.getByRole("switch", { name: "Line 3 in scope" })).toHaveAttribute("aria-checked", "false");
  await expect(page.getByRole("switch", { name: "Line 2 in scope" })).toHaveAttribute("aria-checked", "true");
  await checkLayouts(page, "package-scope");

  await page.setViewportSize({ width: 1024, height: 844 });
  await expect(page.locator("#review-scope")).toHaveCSS("position", "sticky");
  await expect(page.locator("#review-scope")).toHaveCSS("top", "64px");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024);

  const firstLine = page.getByRole("switch", { name: "Line 1 in scope" });
  await firstLine.click();
  await expect(page.getByText(/^1 line in scope looks the same as another line\./)).toBeVisible();
  await firstLine.click();
  await expect(page.getByText(/^2 lines in scope look the same as another line\./)).toBeVisible();

  await page.getByRole("link", { name: "Set package currency" }).click();
  await page.getByLabel("Currency").selectOption("USD");
  await page.getByRole("button", { name: "Save details" }).click();
  await expect(page.getByText("Before you can review", { exact: true })).toBeHidden();
  await page.getByRole("checkbox", { name: /I have checked the lines/ }).check();
  await page.getByRole("button", { name: "Review and lock scope" }).click();
  await expect(page.getByText("Scope reviewed and locked", { exact: true })).toBeVisible();
  await expect(page.getByRole("switch")).toHaveCount(0);

  await page.getByRole("button", { name: "Start a new revision" }).click();
  await page.getByRole("link", { name: "Revision 1", exact: true }).click();
  await expect(page).toHaveURL(/\?rev=1$/);
  await expect(page.getByText("You are viewing revision 1, an earlier reviewed scope")).toBeVisible();
  await expect(page.getByRole("region", { name: "Scope lines table" })).toContainText("Left out");
  await expect(page.getByRole("button", { name: "Start a new revision" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Review and lock scope" })).toBeHidden();

  await page.goto(importUrl);
  await expect(page.getByRole("heading", { name: "Takeoff already imported" })).toBeVisible();
  await expect(page.getByText("2 ready for scope · 1 needs attention · 1 blank row skipped", { exact: true })).toBeVisible();
  await expect(commit).toBeHidden();
});

test("preview accepts consistent trailing cells but flags a wider shifted row", async ({ page }) => {
  await page.goto(PROJECT);
  await page.getByRole("button", { name: "New package" }).click();
  await page.getByLabel("Package name").fill("Preview row widths");
  await page.getByRole("button", { name: "Create package" }).click();
  await page.getByLabel("Takeoff file").setInputFiles({
    name: "row-widths.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Description,Quantity,Unit,Notes\nConduit,10,EA,ok,\nBox,5,EA,ok,\nTHHN wire,1,000,FT,,\n"),
  });
  await page.getByRole("button", { name: "Upload takeoff" }).click();

  await expect(page.getByRole("heading", { name: "Import takeoff" })).toBeVisible();
  const preview = page.getByRole("region", { name: "Source row preview table" });
  await expect(preview.getByRole("row", { name: /Conduit/ }).getByText("Ready", { exact: true })).toBeVisible();
  await expect(preview.getByRole("row", { name: /Box/ }).getByText("Ready", { exact: true })).toBeVisible();
  await expect(preview.getByRole("row", { name: /THHN wire/ })).toContainText("Row has 6 cells under 4 headings");
});
