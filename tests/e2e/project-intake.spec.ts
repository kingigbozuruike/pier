import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { avery } from "../integration/helpers";
import { E2E_ORIGIN } from "./origin";

/** The demonstration's own documents, uploaded the way a GC would send them. */
const summit = (name: string) => join(process.cwd(), "docs/demo/summit", name);

const identify = (context: BrowserContext) => context.addCookies([
  { name: "pier_local_identity", value: `${avery.userId}:${avery.orgId}`, url: E2E_ORIGIN },
]);
const prefix = `e2e-${randomUUID().slice(0, 8)}`;

test("creates a project from the short form with its documents and shows them unread", async ({ page, context }) => {
  await identify(context);
  await page.goto("/");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "New project" }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  const name = `Summit Office Development ${prefix}`;
  await dialog.getByRole("textbox", { name: "Project name" }).fill(name);
  await dialog.getByRole("textbox", { name: "Job reference" }).fill(`SUM-${prefix}`);
  await dialog.getByRole("textbox", { name: "Location" }).fill("2400 Summit Parkway, Boise, Idaho");
  await dialog.getByRole("textbox", { name: "Owner" }).fill("Breakwater Holdings");
  await dialog.getByRole("textbox", { name: "Architect" }).fill("Hollis & Park Architects");
  await dialog.getByRole("combobox", { name: "Project type" }).selectOption("office");
  await dialog.getByRole("combobox", { name: "Design phase" }).selectOption("schematic");
  await dialog.getByLabel("Project documents").setInputFiles([
    summit("owner-program.md"), summit("milestone-schedule.csv"), summit("architect-schematic-design.pdf"),
  ]);
  await dialog.getByRole("button", { name: "Create project" }).click();

  await expect(page).toHaveURL(/\/projects\/[\w-]+\/intake$/);
  await expect(page.getByRole("heading", { name: "Project documents and packages", level: 1 })).toBeVisible();
  await expect(page.getByText("2400 Summit Parkway, Boise, Idaho · Job SUM-", { exact: false })).toBeVisible();
  const documents = page.getByRole("listitem").filter({ hasText: "Uploaded ·" }).filter({ hasText: "owner-program.md" });
  await expect(documents).toContainText("Uploaded");
  await expect(documents).toContainText("Not read");
  await expect(page.getByText("3 documents not read yet")).toBeVisible();
  await expect(page.getByText("Reading is switched off", { exact: true })).toBeVisible();
  await expect(page.getByText("Document reading is switched off for this workspace.")).toBeVisible();
  await expect(page.getByText("Not read yet: read the documents to classify them and propose packages.").first()).toBeVisible();
  await expect(page.getByText("Provisional, cited and unreviewed")).toBeVisible();
  await expect(page.getByText("Nothing has been read yet.", { exact: false })).toBeVisible();
  await expect(page.getByText("Pier read the documents this project arrived with", { exact: false })).toHaveCount(0);

  // A failed reading attempt is reported on the page, never silently dropped.
  const intakeUrl = page.url();
  await page.goto(`${intakeUrl}?reading=failed`);
  await expect(page.getByText("The reading did not complete")).toBeVisible();
  await expect(page.getByText("The documents were kept and are still unread.", { exact: false })).toBeVisible();

  // The project page links to the same document view, and the short form did not create packages.
  await page.goto(intakeUrl);
  await page.getByRole("link", { name: name }).click();
  await expect(page.getByRole("link", { name: "Project documents" })).toHaveAttribute("href", /\/intake$/);
  await page.getByRole("link", { name: "Project documents" }).click();
  await expect(page.getByText("No candidate packages yet")).toBeVisible();
  await expect(page.getByText("Read the documents to classify them and propose packages.", { exact: true })).toBeVisible();
});

test("keeps the document view readable at a narrow width", async ({ page, context }) => {
  await identify(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("main").getByRole("button", { name: "New project" }).click();
  const dialog = page.getByRole("dialog", { name: "New project" });
  await dialog.getByRole("textbox", { name: "Project name" }).fill(`Summit narrow ${prefix}`);
  await dialog.getByLabel("Project documents").setInputFiles(summit("milestone-schedule.csv"));
  await dialog.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Project documents and packages", level: 1 })).toBeVisible();
  await expect(page.getByText("milestone-schedule.csv").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
