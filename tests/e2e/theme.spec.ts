import { expect, test } from "@playwright/test";

test("appearance follows system, persists overrides, and applies before hydration", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/design-system");

  const root = page.locator("html");
  const appearance = page.getByRole("complementary", { name: "Workspace" }).getByRole("combobox", { name: "Appearance" });
  const demoAppearance = page.getByRole("main").getByRole("combobox", { name: "Appearance" });
  await expect(appearance).toBeEnabled();
  await expect(appearance).toHaveValue("system");
  await expect(root).toHaveAttribute("data-theme", "dark");

  await demoAppearance.selectOption("light");
  await expect(appearance).toHaveValue("light");
  await page.reload();
  await expect(appearance).toHaveValue("light");
  await expect(root).toHaveAttribute("data-theme", "light");
  await expect(root).toHaveCSS("color-scheme", "light");

  await appearance.selectOption("system");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).toHaveAttribute("data-theme", "light");

  await appearance.selectOption("dark");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await page.route(/\/_next\/static\/.*\.js(?:\?|$)/, (route) => route.abort());
  await page.reload();
  await expect(appearance).toBeDisabled();
  await expect(root).toHaveAttribute("data-theme", "dark");
  await expect(root).toHaveCSS("color-scheme", "dark");
});

test("appearance persists across workspace routes and Back does not remount the theme script", async ({ page }) => {
  const scriptWarnings: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Encountered a script tag while rendering React component")) {
      scriptWarnings.push(message.text());
    }
  });
  await page.emulateMedia({ colorScheme: "dark" });
  const root = page.locator("html");
  const projectCard = page.locator("main .card").first();
  const rail = page.getByRole("complementary", { name: "Workspace" });
  const appearance = rail.getByRole("combobox", { name: "Appearance" });
  await page.goto("/");
  await expect(appearance).toHaveValue("system");
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(projectCard).toHaveCSS("background-color", "rgb(24, 33, 38)");
  await appearance.selectOption("dark");
  await page.emulateMedia({ colorScheme: "light" });

  await rail.getByRole("link", { name: "Suppliers", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Suppliers", exact: true })).toBeVisible();
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(page.locator("main .card").first()).toHaveCSS("background-color", "rgb(24, 33, 38)");

  await rail.getByRole("link", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(projectCard).toHaveCSS("background-color", "rgb(24, 33, 38)");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Suppliers", exact: true })).toBeVisible();
  await expect(appearance).toBeEnabled();
  await expect(appearance).toHaveValue("dark");
  await expect(root).toHaveCSS("color-scheme", "dark");
  expect(scriptWarnings).toEqual([]);

  await page.goForward();
  await expect(root).toHaveCSS("color-scheme", "dark");
  await page.reload();
  await expect(appearance).toHaveValue("dark");
  await expect(projectCard).toHaveCSS("background-color", "rgb(24, 33, 38)");
  await appearance.selectOption("light");
  await expect(root).toHaveCSS("color-scheme", "light");
  await expect(projectCard).toHaveCSS("background-color", "rgb(255, 255, 255)");
});

for (const theme of ["light", "dark"] as const) {
  test(`shared primitives render accessible states in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.goto("/design-system");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("body")).toHaveCSS("background-color", theme === "light" ? "rgb(247, 248, 250)" : "rgb(16, 22, 25)");
    await expect(page.getByRole("table", { name: "Example package scope" })).toBeVisible();
    await expect(page.getByText("No evidence attached")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Scope revision required" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Scope revision" }))
      .toHaveAccessibleDescription("Enter a revision before continuing.");
    await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();

    const skipLink = page.getByRole("link", { name: "Skip to content" });
    await page.keyboard.press("Tab");
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toHaveCSS("color", theme === "light" ? "rgb(22, 36, 41)" : "rgb(237, 244, 244)");
    await expect(skipLink).toHaveCSS("background-color", theme === "light" ? "rgb(255, 255, 255)" : "rgb(24, 33, 38)");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const tableRegion = page.getByRole("region", { name: "Example package scope table" });
    await expect(tableRegion).toBeFocused();
    await expect(tableRegion).toHaveCSS("outline-style", "solid");
    await expect(tableRegion).toHaveCSS("outline-width", "2px");
    await expect(tableRegion).toHaveCSS("outline-color", theme === "light" ? "rgb(20, 99, 110)" : "rgb(128, 225, 210)");

    const titleField = page.getByRole("textbox", { name: "Package title" });
    await page.getByRole("main").getByRole("combobox", { name: "Appearance" }).focus();
    await page.keyboard.press("Tab");
    await expect(titleField).toBeFocused();
    await expect(titleField).toHaveCSS("outline-style", "solid");
    await expect(titleField).toHaveCSS("outline-width", "2px");
    await expect(titleField).toHaveAccessibleDescription("Use a name your project team recognizes.");

    const save = page.getByRole("button", { name: "Save draft" });
    await expect(save).toHaveCSS("transition-property", "all");
    await save.hover();
    await expect(save).toHaveCSS("background-color", theme === "light" ? "rgb(15, 79, 88)" : "rgb(134, 232, 216)");
  });
}
