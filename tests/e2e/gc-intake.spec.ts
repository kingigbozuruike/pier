import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { intakeDemoActor, seedIntakeDemo } from "../../scripts/gc-intake-demo";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { decideIntake, getIntakeReview } from "../../src/server/gc-intake/service";
import { avery, jordan } from "../integration/helpers";
import { E2E_ORIGIN } from "./origin";

let ids: Awaited<ReturnType<typeof seedIntakeDemo>>;
const path = (id: string) => `/gc-intake/${id}`;
const identify = (context: BrowserContext, actor = intakeDemoActor) => context.addCookies([
  { name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: E2E_ORIGIN },
]);
const prefix = `e2e-${randomUUID().slice(0, 8)}`;

test.beforeAll(async () => {
  loadLocalEnv();
  ids = await seedIntakeDemo(prefix);
});
test.afterAll(closePool);

test("opens the inbox and keeps facts unresolved after an explicit project create", async ({ page, context }) => {
  await identify(context);
  await page.goto("/");
  await page.getByRole("link", { name: "Intake review" }).click();
  const needs = page.getByRole("region", { name: "Inbox" });
  await expect(needs.getByRole("link").first()).toContainText("Quarantined");
  await expect(page.getByRole("heading", { name: "Juniper Library Annex · conflicting job references", level: 1 })).toBeVisible();
  await needs.getByRole("link", { name: /Waterline Arts Center/ }).and(page.locator(`a[href="${path(ids.proposed)}"]`)).click();
  const title = page.getByRole("heading", { level: 1, name: "Waterline Arts Center · bid invitation" });
  await expect(title).toBeFocused();
  await expect(page.getByText("No candidate project was found.")).toBeVisible();
  await expect(page.getByText("Not provided", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("The fixture does not interpret this drawing.")).toBeVisible();
  const review = await getIntakeReview(intakeDemoActor, ids.proposed);
  await expect(page.getByRole("link", { name: "packages.csv" })).toHaveAttribute("href",
    `/artifacts/${review.sources.find((source) => source.role === "package_sheet")!.artifactId}`);
  await page.getByText("Show full SHA-256 checksums").click();
  await expect(page.getByText(review.sources.find((source) => source.role === "package_sheet")!.sha256)).toBeVisible();
  const open = page.getByRole("button", { name: "Create new", exact: true });
  await open.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await open.click();
  await expect(dialog.getByLabel("Project name")).toHaveValue("Waterline Arts Center");
  await dialog.getByLabel("Project name").fill(`Waterline Arts Center ${prefix}`);
  await dialog.getByLabel("Job reference").fill(`BW-${prefix}`);
  await expect(dialog.getByLabel("Reason (optional)")).not.toHaveAttribute("required", "");
  await dialog.getByRole("button", { name: "Create new project" }).click();
  await expect(page.getByRole("heading", { name: "Project created" })).toBeFocused();
  await expect(page.getByText("Decision recorded. This choice is final.")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Create new", exact: true })).toHaveCount(0);
  await expect(page.getByText("Not provided", { exact: true }).first()).toBeVisible();
  expect((await getIntakeReview(intakeDemoActor, ids.proposed)).decision).toMatchObject({ kind: "create", reason: "No reason provided." });
});

test("a received successor stays pending until the project link is audited; a stale open form cannot overwrite it", async ({ page, context }) => {
  await identify(context);
  const other = await context.newPage();
  await page.goto(path(ids.original));
  await expect(page.getByText("A newer source was received, but has no recorded project link.")).toBeVisible();
  await page.getByRole("link", { name: "Review newer source" }).click();
  await expect(page.getByText("Pending, not yet accepted", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Differs from predecessor: 48")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Project link recorded" })).toHaveCount(0);
  await page.getByRole("button", { name: "Link to…" }).click();
  const stale = page.getByRole("dialog");
  await expect(stale.getByLabel("Project to link").locator("option:checked")).toContainText("Harbor Market Hall");
  await expect(stale.getByText("Linking records this revision’s project association.", { exact: false })).toBeVisible();
  await stale.getByLabel("Reason").fill("This stale decision must not write");

  await other.goto(path(ids.pending));
  await other.getByRole("button", { name: "Link to…" }).click();
  const dialog = other.getByRole("dialog");
  await dialog.getByLabel("Reason").fill("Project link confirmed in second tab");
  await dialog.getByRole("button", { name: "Link to a project" }).click();
  await expect(other.getByRole("heading", { name: "Project link recorded" })).toBeFocused();
  await expect(other.getByText(/stay unresolved\. No facts were confirmed and no inquiry was authorized/)).toBeVisible();
  await stale.getByRole("button", { name: "Link to a project" }).click();
  await expect(stale.getByRole("alert")).toContainText("Intake already has a final decision");
  await stale.getByRole("link", { name: "Reload status" }).click();
  await expect(page.getByRole("heading", { name: "Project link recorded" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Link to…" })).toHaveCount(0);
  await expect(page.getByText(/This stale decision must not write/)).toHaveCount(0);
  const count = await getPool().query(`select 1 from gc_intake_decisions where intake_id = $1`, [ids.pending]);
  expect(count.rowCount).toBe(1);
  const outbound = await getPool().query(`select id from outbound_messages where org_id = $1`, [intakeDemoActor.orgId]);
  expect(outbound.rowCount).toBe(0);
  await page.goto(path(ids.original));
  await expect(page.getByText("A newer revision has a recorded project link.")).toBeVisible();
  await other.close();
});

test("quarantines unmatched lineage, preserves conflicts, and denies cross-tenant evidence and stale forms", async ({ page, context }) => {
  await identify(context);
  await page.goto(path(ids.ambiguous));
  await expect(page.getByRole("heading", { name: "Quarantined intake" })).toBeVisible();
  await expect(page.getByText(/Unresolved: sources disagree/)).toBeVisible();
  await expect(page.getByText("Contradicting identifiers").first()).toBeVisible();
  await page.getByRole("button", { name: "Link to…" }).click();
  const open = page.getByRole("dialog");
  await expect(open.getByLabel("Project to link")).toHaveValue("");
  await open.getByRole("button", { name: "Link to a project" }).click();
  await expect(open.getByText("Choose a project to link.")).toBeVisible();
  await expect(open.getByLabel("Project to link")).toBeFocused();
  await open.getByRole("button", { name: "Cancel" }).click();
  await page.goto(path(ids.unmatched));
  await expect(page.getByText(/No predecessor link/).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Create new" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Link to…" })).toHaveCount(0);
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  const reject = page.getByRole("dialog");
  await reject.getByRole("button", { name: "Reject message" }).click();
  await expect(reject.getByLabel("Reason")).toBeFocused();
  await expect(reject.getByLabel("Reason")).toHaveAttribute("aria-invalid", "true");
  await reject.getByLabel("Reason").fill("Unknown fictional predecessor");

  const evidence = (await getIntakeReview(intakeDemoActor, ids.unmatched)).sources.find((item) => item.role === "drawing")!;
  await identify(context, avery);
  await reject.getByRole("button", { name: "Reject message" }).click();
  await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
  await expect(page.getByText("Unknown fictional predecessor")).toHaveCount(0);
  expect((await page.request.get(`/artifacts/${evidence.artifactId}`)).status()).toBe(404);
  await page.goto("/gc-intake");
  await expect(page.getByText("No inbound project emails waiting")).toBeVisible();
  await expect(page.getByRole("link", { name: "Intake review", exact: true })).toHaveCount(0);
  await identify(context, jordan);
  await page.goto(path(ids.unmatched));
  await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();

  await identify(context);
  await page.goto(path(ids.unmatched));
  await page.getByRole("button", { name: "Reject", exact: true }).click();
  await reject.getByLabel("Reason").fill("Unknown fictional predecessor");
  await reject.getByRole("button", { name: "Reject message" }).click();
  await expect(page.getByRole("heading", { name: "Message rejected" })).toBeFocused();
  expect((await getIntakeReview(intakeDemoActor, ids.unmatched)).decision?.projectId).toBeNull();
  expect((await page.request.get(`/artifacts/${evidence.artifactId}`)).status()).toBe(200);
});

test("an explicit link on ambiguous identity leaves the conflicting values read-only", async ({ page, context }) => {
  await identify(context);
  await page.goto(path(ids.ambiguous));
  await page.getByRole("button", { name: "Link to…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Project to link").selectOption({ label: "Juniper Library Annex · BW-220" });
  await dialog.getByLabel("Reason").fill("Link the project, not the conflicting references");
  await dialog.getByRole("button", { name: "Link to a project" }).click();
  await expect(page.getByRole("heading", { name: "Project link recorded" })).toBeVisible();
  await expect(page.getByText(/Unresolved: sources disagree/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Use this value|Confirm field/ })).toHaveCount(0);
});

test("reviews desktop and 390px layouts with keyboard, coarse targets and axe", async ({ browser }) => {
  const demo = process.env.GC_INTAKE_SCREENSHOTS ? ids : await seedIntakeDemo(`${prefix}-qa`);
  const scenarios = [
    { key: "review", id: demo.link, title: "Juniper Library Annex · bid documents" },
    { key: "pending", id: demo.pending, title: "Harbor Market Hall · revised package sheet" },
    { key: "quarantine", id: demo.ambiguous, title: "Juniper Library Annex · conflicting job references" },
  ];
  for (const width of [1280, 390, 320]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 }, reducedMotion: "reduce", hasTouch: width < 500, isMobile: width < 500,
    });
    await identify(context);
    const page = await context.newPage();
    for (const scenario of scenarios) {
      await page.goto(path(scenario.id));
      await expect(page.getByRole("heading", { level: 1, name: scenario.title })).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (width !== 320) {
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
          const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
          expect(result.violations).toEqual([]);
        }
        await page.emulateMedia({ colorScheme: "light" });
        await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      }
      if (process.env.GC_INTAKE_SCREENSHOTS && width !== 320) {
        await page.screenshot({ fullPage: true, style: "nextjs-portal { display: none }",
          path: join(process.env.GC_INTAKE_SCREENSHOTS, `${scenario.key}-${width}.png`) });
      }
    }
    if (width === 390) {
      const trigger = page.getByRole("button", { name: "Link to…" });
      expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading")).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Close dialog" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await page.getByRole("link", { name: "Back to inbox" }).click();
      await expect(page.getByRole("heading", { name: "Intake review", level: 1 })).toBeFocused();
      await page.getByRole("link", { name: /Harbor Market Hall · revised package sheet/ })
        .and(page.locator(`a[href="${path(demo.pending)}"]`)).click();
      await expect(page.getByRole("heading", { name: scenarios[1]!.title, level: 1 })).toBeFocused();
    }
    await context.close();
  }
  const unlinked = await getIntakeReview(intakeDemoActor, demo.pending);
  expect(unlinked.decision).toBeNull();
  const original = await getIntakeReview(intakeDemoActor, demo.original);
  expect(original.revision.supersededByIntakeId).toBe(demo.pending);
  expect(original.revision.linkedSuccessorId).toBeNull();
  await decideIntake(intakeDemoActor, demo.pending, {
    kind: "reject", reason: "Fictional visual verification complete", proposalSha256: unlinked.proposalSha256,
  });
  expect((await getIntakeReview(intakeDemoActor, demo.original)).revision.linkedSuccessorId).toBeNull();
});

test("shows decision confirmations, optional Create reason and the real pending-predecessor lock at both widths", async ({ browser }) => {
  for (const width of [1280, 390]) {
    const demo = await seedIntakeDemo(`${prefix}-dialogs-${width}`);
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce", colorScheme: "light",
      hasTouch: width === 390, isMobile: width === 390 });
    await identify(context);
    const page = await context.newPage();
    const capture = (name: string, fullPage = false) => process.env.GC_INTAKE_SCREENSHOTS
      ? page.screenshot({ fullPage, style: "nextjs-portal { display: none }",
        path: join(process.env.GC_INTAKE_SCREENSHOTS, `${name}-${width}.png`) }) : undefined;
    const dialog = page.getByRole("dialog");

    await page.goto(path(demo.proposed));
    await expect(page.getByText("Estimate", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Structural steel framing", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create new", exact: true }).click();
    await expect(dialog.getByLabel("Reason (optional)")).toBeVisible();
    await expect(dialog.getByLabel("Reason (optional)")).not.toHaveAttribute("required", "");
    await capture("create-dialog");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.goto(path(demo.unmatched));
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(dialog.getByLabel("Reason")).toHaveAttribute("required", "");
    await capture("reject-dialog");
    await dialog.getByRole("button", { name: "Reject message" }).click();
    await expect(dialog.getByLabel("Reason")).toBeFocused();
    await expect(dialog.getByText("Enter a reason between 3 and 500 characters.")).toBeVisible();
    await capture("missing-reason");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await page.goto(path(demo.pending));
    await page.getByRole("button", { name: "Link to…" }).click();
    await expect(dialog.getByLabel("Project to link").locator("option:checked")).toContainText("Harbor Market Hall");
    await expect(dialog.getByText(/This choice is final; there is no unlink or split/)).toBeVisible();
    await dialog.getByLabel("Reason").fill("Reviewed the fictional predecessor and project identity.");
    await capture("link-dialog");
    await dialog.getByRole("button", { name: "Link to a project" }).click();
    await expect(page.getByRole("heading", { name: "Project link recorded" })).toBeFocused();
    const decided = await getIntakeReview(intakeDemoActor, demo.pending);
    const short = `${decided.proposalSha256.slice(0, 8)}…${decided.proposalSha256.slice(-8)}`;
    const receipt = page.getByRole("region", { name: "Project link recorded" });
    await expect(receipt).toContainText(/Morgan Ellis · [A-Z][a-z]{2} \d+, \d{4}, \d+:\d{2} [AP]M UTC/);
    await expect(receipt).toContainText("Reviewed the fictional predecessor and project identity.");
    await expect(receipt).toContainText(short);
    await expect(receipt).not.toContainText(decided.proposalSha256);
    await expect(page.getByRole("link", { name: "Full digest in audit trail" })).toHaveAttribute("href", "#intake-audit");
    await expect(receipt).toContainText("2 missing and 3 unreadable fields stay unresolved. No facts were confirmed and no inquiry was authorized.");
    await expect(receipt).not.toContainText("not Found");
    if (width === 1280) {
      const selected = page.getByRole("region", { name: "Inbox" }).locator('a[aria-current="page"]');
      await expect(selected).toHaveCount(1);
      await expect(selected).toHaveAttribute("href", path(demo.pending));
      await expect(selected).toContainText("Linked");
      await expect(selected).not.toContainText("Revision pending");
    }
    await page.mouse.move(0, 0);
    await capture("outcome");

    await page.goto(path(demo.original));
    await expect(page.getByRole("heading", { name: "Project link recorded" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Create new|Link to…|^Reject$/ })).toHaveCount(0);
    await capture("resolved-no-action", true);
    await page.goto(path(demo.locked));
    await expect(page.getByText("Project link locked")).toBeVisible();
    await expect(page.getByText("The predecessor must have a recorded project decision before this revision can be linked.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Link to…" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    const revision = await getIntakeReview(intakeDemoActor, demo.locked);
    expect(revision.revision.issue).toBeNull();
    expect((await getIntakeReview(intakeDemoActor, revision.revision.priorIntakeId!)).decision).toBeNull();
    await capture("predecessor-locked", true);
    await context.close();
  }
});
