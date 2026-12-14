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
