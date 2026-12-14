import { expect, test } from "@playwright/test";

const PROJECT = "/projects/00000000-0000-4000-c000-000000000001";

test("desktop rail marks the current section and the skip link reaches main", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const rail = page.getByRole("complementary", { name: "Workspace" });
  const nav = rail.getByRole("navigation", { name: "Primary" });
  await expect(rail).toBeVisible();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeHidden();
  await expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("link", { name: "Suppliers" })).not.toHaveAttribute("aria-current");
  await expect(page.getByRole("note")).toContainText("Local synthetic workspace");

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("main#main")).toBeFocused();

  await page.goto(PROJECT);
  await expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");

  await nav.getByRole("link", { name: "Suppliers" }).click();
  await expect(page).toHaveURL(/\/suppliers$/);
  await expect(nav.getByRole("link", { name: "Suppliers" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("banner")).toContainText("Suppliers");
});

test("narrow screens use a keyboard-accessible navigation drawer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  await expect(page.getByRole("complementary", { name: "Workspace" })).toBeHidden();
  const trigger = page.getByRole("button", { name: "Open navigation" });
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(drawer).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(drawer.getByRole("button", { name: "Close navigation" })).toBeFocused();
  await expect(drawer.getByRole("combobox", { name: "Synthetic buyer" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await drawer.getByRole("link", { name: "Suppliers" }).click();
  await expect(page).toHaveURL(/\/suppliers$/);
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("banner")).toContainText("Suppliers");
});

test("switching the synthetic buyer updates the rail identity and workspace", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const rail = page.getByRole("complementary", { name: "Workspace" });
  await expect(rail).toContainText("Avery Chen");
  await expect(rail).toContainText("Northbank Builders (synthetic)");

  await rail.getByRole("combobox", { name: "Synthetic buyer" }).selectOption({ label: "Sam Okafor · Southgate Construction (synthetic)" });
  await expect(rail.getByText("Sam Okafor", { exact: true })).toBeVisible();
  await expect(rail.getByRole("link", { name: /Pier/ })).toContainText("Southgate Construction (synthetic)");
});

test("not-found keeps the shell and offers a way back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const response = await page.goto("/projects/00000000-0000-4000-c000-000000000099");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("complementary", { name: "Workspace" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
  await page.getByRole("link", { name: "Back to projects" }).click();
  await expect(page.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
});

test("missing package flow pages return HTTP 404", async ({ request }) => {
  const missing = "00000000-0000-4000-c000-000000000099";
  const pkg = `${PROJECT}/packages/${missing}`;
  const rfq = `${pkg}/rfqs/${missing}`;

  for (const url of [pkg, `${pkg}/imports/${missing}`, rfq, `${rfq}/quotes/${missing}`]) {
    expect((await request.get(url)).status(), url).toBe(404);
  }
});

test("the rail and drawer switch appearance without page overflow", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  const rail = page.getByRole("complementary", { name: "Workspace" });
  const trigger = page.getByRole("button", { name: "Open navigation" });

  for (const width of [1440, 390]) {
    const mobile = width === 390;
    await page.setViewportSize({ width, height: 900 });
    if (mobile) {
      await trigger.focus();
      await page.keyboard.press("Enter");
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveCSS("animation-name", "none");
    }
    const appearance = (mobile ? drawer : rail).getByRole("combobox", { name: "Appearance" });
    for (const [theme, canvas] of [["dark", "rgb(16, 22, 25)"], ["light", "rgb(247, 248, 250)"]] as const) {
      await appearance.selectOption(theme);
      await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
      await expect(page.locator("body")).toHaveCSS("background-color", canvas);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
    if (mobile) {
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(drawer).toBeHidden();
    }
  }
});

test.describe("short touch viewports", () => {
  test.use({ hasTouch: true, reducedMotion: "reduce" });

  for (const width of [844, 1440]) {
    test(`the ${width === 844 ? "drawer" : "desktop rail"} scrolls from navigation to appearance`, async ({ page }) => {
      await page.setViewportSize({ width, height: 220 });
      await page.goto("/");
      const drawer = page.getByRole("dialog", { name: "Navigation" });
      if (width === 844) await page.getByRole("button", { name: "Open navigation" }).click();
      const rail = width === 844 ? drawer : page.getByRole("complementary", { name: "Workspace" });
      const navigation = rail.getByRole("navigation", { name: "Primary" });
      const projects = navigation.getByRole("link", { name: "Projects" });
      const suppliers = navigation.getByRole("link", { name: "Suppliers" });
      const appearance = rail.getByRole("combobox", { name: "Appearance" });
      await expect(projects).toBeInViewport({ ratio: 1 });
      await expect(suppliers).toBeInViewport({ ratio: 1 });
      await expect(appearance).not.toBeInViewport();

      await suppliers.hover();
      await page.mouse.wheel(0, 500);
      await expect(appearance).toBeInViewport({ ratio: 1 });
      await expect(projects).not.toBeInViewport();
      await appearance.selectOption("dark");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

      await appearance.hover();
      await page.mouse.wheel(0, -500);
      await expect(projects).toBeInViewport({ ratio: 1 });
      await expect(suppliers).toBeInViewport({ ratio: 1 });
    });
  }
});
