import { expect, test } from "@playwright/test";
import { expectPlainLanguage, holdMail, releaseMail } from "./run";

/**
 * The Live Pilot from the outside: how it looks when nothing has arrived, and — in PR B — what it
 * does with everything that follows. The suite runs in order because it is one run's life.
 *
 * The mailbox is held empty at the start, so the waiting state is a state the run is in rather than a
 * frame a test happens to catch.
 */
test.describe.configure({ mode: "serial" });

test("the pilot waits for the inbox, with nothing to press", async ({ page }) => {
  await holdMail();
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Live Pilot" })).toBeVisible();
  await expect(page.getByText("Pier is watching the inbox.")).toBeVisible();
  // Signing in lands here: no project list, no tabs, no workspace to find the pilot in.
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByText("Local workspace")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /check|refresh|sync/i })).toHaveCount(0);
  await expectPlainLanguage(page);
});

test("one notice says who wrote, which project it is and what Pier read", async ({ page }) => {
  await holdMail();
  await page.goto("/");
  await expect(page.getByText("Pier is watching the inbox.")).toBeVisible();
  await releaseMail();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("SUM-104")).toBeVisible();
  await expect(page.getByText(/From dana\.whitfield@halstead-pike\.example/)).toBeVisible();
  await expect(page.getByText("3 documents")).toBeVisible();
  await expect(page.getByText("1180 Kestrel Parkway, Summit Ridge, Colorado")).toBeVisible();
  await expect(page.getByText("Schematic design, about 60 percent complete")).toBeVisible();
  // The email itself is never on the screen.
  await expect(page.getByText("Cordelia asked us to get it to you")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Approve" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Not a project" })).toBeVisible();
  await expectPlainLanguage(page);
});

test("approving once creates the project with everything Pier read, and looks up the market", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Approve" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible();
  for (const heading of ["Packages", "Still needed", "Market research", "Documents"]) {
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  }
  await expect(page.getByText("1180 Kestrel Parkway, Summit Ridge, Colorado · Schematic design")).toBeVisible();
  await expect(page.getByText("Structural steel framing and steel deck")).toBeVisible();
  await expect(page.getByText("Week 48 · 29 November 2027")).toBeVisible();
  await expect(page.getByText("Main electrical switchgear and distribution")).toBeVisible();
  await expect(page.getByText("Summit Ridge Development LLC")).toBeVisible();
  // Approve and Not a project are gone: the screen has nothing left to ask.
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  // Research arrives by itself, dated, with its source.
  await expect(page.getByText("Colorado structural steel mill order lead times")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("18 November 2026")).toBeVisible();
  await expectPlainLanguage(page);
});

test("the same screen keeps one project when the page is reloaded and two tabs are open", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible();
  const second = await context.newPage();
  await second.goto("/");
  await second.getByRole("heading", { name: "Summit Office Development" }).waitFor();
  // A second tab repeats nothing: the same one project, the same one notice, no second approval.
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toHaveCount(1);
  await expect(second.getByRole("button", { name: "Approve" })).toHaveCount(0);
  await second.close();
});
