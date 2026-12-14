import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("project and package creation open focused panels and retain rejected submissions", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: /Riverside Medical Office Building/ })).toContainText("NB-2611");

  const newProject = main.getByRole("button", { name: "New project" });
  const projectPanel = page.getByRole("dialog", { name: "New project" });
  await newProject.focus();
  await page.keyboard.press("Enter");
  await expect(projectPanel.getByRole("textbox", { name: "Project name" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(projectPanel).toBeHidden();
  await expect(newProject).toBeFocused();

  await newProject.click();
  await projectPanel.getByRole("textbox", { name: "Job reference" }).fill("E2E-123");
  await projectPanel.getByRole("button", { name: "Create project" }).click();
  await expect(projectPanel.getByRole("textbox", { name: "Project name" })).toHaveAccessibleDescription("Enter a project name");
  await expect(projectPanel.getByRole("textbox", { name: "Project name" })).toHaveAttribute("aria-invalid", "true");
  await expect(projectPanel.getByRole("alert")).toHaveText("Enter a project name");
  await expect(projectPanel.getByRole("textbox", { name: "Job reference" })).toHaveValue("E2E-123");
  const projectName = `Synthetic job ${randomUUID().slice(0, 8)}`;
  await projectPanel.getByRole("textbox", { name: "Project name" }).fill(projectName);
  await projectPanel.getByRole("button", { name: "Create project" }).click();

  await expect(main.getByRole("heading", { name: projectName })).toBeVisible();
  await expect(main.getByText("No packages yet")).toBeVisible();
  const projectUrl = page.url();
  await main.getByRole("button", { name: "New package" }).click();
  const packagePanel = page.getByRole("dialog", { name: "New package" });
  await packagePanel.getByRole("button", { name: "Create package" }).click();
  await expect(packagePanel.getByRole("textbox", { name: "Package name" })).toHaveAccessibleDescription("Enter a package name");
  await expect(packagePanel.getByRole("textbox", { name: "Package name" })).toHaveAttribute("aria-invalid", "true");
  await expect(packagePanel.getByRole("alert")).toHaveText("Enter a package name");
  await packagePanel.getByRole("textbox", { name: "Package name" }).fill("Synthetic decking");
  await packagePanel.getByRole("button", { name: "Create package" }).click();
  await expect(page).toHaveURL(/\/packages\/[\w-]+$/);

  await page.goto(projectUrl);
  const row = main.getByRole("link", { name: /Synthetic decking/ });
  await expect(row).toContainText("0 lines in scope");
  await expect(row).toContainText("Draft · rev 1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("supplier and contact forms keep their errors and actions attached to the record", async ({ page }) => {
  await page.goto("/suppliers");
  const main = page.getByRole("main");
  const addSupplier = main.getByRole("button", { name: "Add supplier" });
  await addSupplier.focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "Add supplier" });
  const supplierName = `Synthetic supplier ${randomUUID().slice(0, 8)}`;
  await panel.getByRole("button", { name: "Add supplier", exact: true }).click();
  await expect(panel.getByRole("textbox", { name: "Supplier name" })).toHaveAccessibleDescription("Enter the supplier name");
  await panel.getByRole("textbox", { name: "Supplier name" }).fill(supplierName);
  await panel.getByRole("button", { name: "Add supplier", exact: true }).click();
  await expect(panel.getByRole("status")).toHaveText("Supplier added");
  await panel.getByRole("button", { name: "Close add supplier" }).click();
  await expect(addSupplier).toBeFocused();

  const contacts = main.getByRole("region", { name: `Contacts for ${supplierName}` });
  await expect(contacts.getByText(/No contacts yet/)).toBeVisible();
  await contacts.getByText("Add a contact", { exact: false }).click();
  await contacts.getByRole("textbox", { name: "Contact name" }).fill("Jamie Synthetic");
  await contacts.getByRole("textbox", { name: "Email" }).fill("not an email");
  await contacts.getByRole("button", { name: "Add contact" }).click();
  await expect(contacts.getByRole("textbox", { name: "Email" })).toHaveAttribute("aria-invalid", "true");
  await expect(contacts.getByRole("textbox", { name: "Contact name" })).toHaveValue("Jamie Synthetic");
  await contacts.getByRole("textbox", { name: "Email" }).fill("jamie@example.test");
  await contacts.getByRole("button", { name: "Add contact" }).click();
  await expect(contacts.getByText("jamie@example.test", { exact: true })).toBeVisible();

  const contact = contacts.getByRole("listitem").filter({ hasText: "Jamie Synthetic" });
  await contact.getByText("Edit", { exact: false }).click();
  await contact.getByRole("textbox", { name: "Email" }).fill("jamie.updated@example.test");
  await contact.getByRole("button", { name: "Save contact" }).click();
  await expect(contacts.getByText("jamie.updated@example.test", { exact: true })).toBeVisible();

  await contacts.getByRole("button", { name: "Archive Jamie Synthetic" }).click();
  await expect(contacts.getByText("Archived", { exact: true })).toBeVisible();
  await expect(contacts.getByText("Edit", { exact: false })).toHaveCount(0);
  await contacts.getByRole("button", { name: "Restore Jamie Synthetic" }).click();
  await expect(contacts.getByText("Archived", { exact: true })).toHaveCount(0);
  await expect(contacts.getByText("Edit", { exact: false })).toBeVisible();
});
