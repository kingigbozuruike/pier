import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool } from "../../src/server/db/pool";
import { configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { saveContact } from "../../src/server/suppliers/service";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getObjectStore } from "../../src/server/storage/object-store";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery } from "../integration/helpers";

const tag = randomUUID().slice(0, 8);
const name = (supplier: string) => `${supplier} (a11y ${tag})`;
let mailbox: Awaited<ReturnType<typeof configureSourcingMailbox>>;
const VIEWPORTS = [
  { label: "1280px", viewport: { width: 1280, height: 800 }, phone: false },
  { label: "390px", viewport: { width: 390, height: 844 }, phone: true },
] as const;

test.beforeAll(async () => {
  loadLocalEnv();
  const lighting = `a11y.${tag}.lighting`, wire = `a11y.${tag}.wire`;
  const contact = (person: string) => [{ name: person, email: `${person.split(" ")[0]!.toLowerCase()}@${tag}.a11y.example`, rfqDefault: true }];
  await importSupplierDirectory(avery, {
    categories: [{ code: lighting, name: "Lighting", terms: [`LED troffer ${tag}`] }, { code: wire, name: "Wire & cable", terms: [`Copper cable ${tag}`] }],
    suppliers: [
      { name: name("Lumen Works"), contacts: contact("Ana Ruiz"), capabilities: [{ category: lighting }, { category: wire }], servicePostalPrefixes: ["787"] },
      { name: name("Alto Lighting"), contacts: contact("Sara Finn"), capabilities: [{ category: lighting }], servicePostalPrefixes: ["750"] },
      { name: name("Northbeam Supply"), capabilities: [{ category: lighting }], servicePostalPrefixes: ["787"] },
      { name: name("Arc & Field Architectural Lighting Distributors"), contacts: contact("Jan Bright"), capabilities: [{ category: lighting, excludedTerms: ["recessed"] }], servicePostalPrefixes: ["787"] },
      { name: name("Copperline"), contacts: contact("Sol Hart"), capabilities: [{ category: wire }], servicePostalPrefixes: ["787"] },
    ],
  });
  mailbox = await configureSourcingMailbox(avery, { address: `a11y-${tag}@buyer.example`, displayName: "Accessibility fixture", enabled: true });
});

test.afterAll(async () => {
  if (mailbox) await configureSourcingMailbox(avery, { ...mailbox, enabled: false });
  await closePool();
});

async function startRun(rows: string[]) {
  return startSourcingFromTakeoff(getObjectStore(), avery, electricalJob({
    jobReference: `A11Y-${randomUUID()}`, projectName: "Juniper Library (synthetic)", packageName: "Electrical rough-in",
    needBy: "2099-03-15", responseDue: "2099-03-01",
  }), { filename: "a11y.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\n${rows.join("\n")}\n`) });
}

async function preparedRun() {
  const { runId } = await startRun([`E-1,Recessed LED troffer ${tag},4000K,48,EA,`, `E-2,Copper cable ${tag},THHN,24,FT,`, "E-3,Unclassified bracket,Custom,5,EA,"]);
  await drainJobs(JOB_DEFINITIONS);
  const prepared = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
  return { runId, prepared };
}

async function expectNoViolations(page: Page, state: string) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  expect(violations.map(({ id, nodes }) => `${state}: ${id} ${nodes.map((node) => node.target.join(" ")).join(", ")}`)).toEqual([]);
}

async function open(browser: Browser, viewport: (typeof VIEWPORTS)[number], colorScheme: "light" | "dark") {
  const context = await browser.newContext({ viewport: viewport.viewport, hasTouch: viewport.phone, colorScheme });
  return { context, page: await context.newPage() };
}

for (const colorScheme of ["light", "dark"] as const) for (const viewport of VIEWPORTS) {
  test(`axe finds no violations in the sourcing review states (${colorScheme}, ${viewport.label})`, async ({ browser }) => {
    const { runId, prepared } = await preparedRun();
    const { context, page } = await open(browser, viewport, colorScheme);
    try {
      await page.goto(`/sourcing/${runId}`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeVisible();
      await expectNoViolations(page, "queue");
      const review = page.getByRole("button", { name: "Review 2 RFQs" });
      const approval = page.getByRole("dialog", { name: "One batch approval" });
      await review.click();
      await expect(approval.getByRole("heading", { name: "One batch approval" })).toBeFocused();
      await expectNoViolations(page, "approval review");
      await page.keyboard.press("Escape");

      await page.getByRole("link", { name: "Search all suppliers", exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: /suppliers in Lighting$/ })).toBeVisible();
      await expectNoViolations(page, "workbench");
      await page.getByRole("button", { name: "Review lighting gap" }).click();
      await expect(page.getByRole("dialog", { name: "Review supplier coverage" })).toBeVisible();
      await expectNoViolations(page, "gap decision");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: name("Alto Lighting"), exact: true }).click();
      await expect(page.getByRole("dialog", { name: name("Alto Lighting") }).getByRole("listitem")).toHaveText(["Does not deliver to the site's postal area"]);
      await expectNoViolations(page, "supplier evidence");
      await page.keyboard.press("Escape");
      for (const supplier of ["Lumen Works", "Alto Lighting", "Northbeam Supply", "Arc & Field Architectural Lighting Distributors"]) {
        await page.getByRole("button", { name: `Save ${name(supplier)} for comparison` }).click();
      }
      await expect(page.getByRole("dialog", { name: "Compare suppliers" }).getByRole("status")).toHaveText("Comparison fullRemove a pin to make room.");
      await expectNoViolations(page, "compare full");
      await page.keyboard.press("Escape");
      if (viewport.phone) {
        await page.getByRole("button", { name: "Filters (1 active)" }).click();
        await expect(page.getByRole("dialog", { name: "Filter suppliers" })).toBeVisible();
        await expectNoViolations(page, "filters");
        await page.keyboard.press("Escape");
      }
      await page.getByRole("searchbox", { name: "Search directory" }).fill("nothing matches this");
      await expect(page.getByText("No matches", { exact: true })).toBeVisible();
      await expectNoViolations(page, "filtered empty");

      await page.getByRole("link", { name: "Back to review queue" }).click();
      await page.getByRole("button", { name: "Accept one supplier" }).click();
      await review.click();
      await approval.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
      const item = prepared.items.find((entry) => entry.contact_name === "Ana Ruiz")!;
      await saveContact(avery, item.supplier_id, item.contact_id, { name: "Ana Ruiz", email: `ana-${randomUUID().slice(0, 8)}@${tag}.a11y.example` });
      await approval.getByRole("button", { name: /^Approve 2 synthetic RFQs/ }).click();
      await expect(approval.getByRole("alert")).toBeFocused();
      await expectNoViolations(page, "approval error");
      await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
      await approval.getByRole("button", { name: "Reload batch" }).click();
      await review.click();
      await approval.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
      await approval.getByRole("button", { name: /^Approve 2 synthetic RFQs/ }).click();
      await expect(page.getByRole("dialog", { name: "Approval recorded" }).getByRole("status")).toContainText("2 RFQs were queued");
      await expectNoViolations(page, "approved");
    } finally {
      await context.close();
    }
  });
}

test("planning and empty-directory states have no axe violations and stop the pulse under reduced motion", async ({ browser }) => {
  for (const colorScheme of ["light", "dark"] as const) for (const viewport of VIEWPORTS) {
    const { runId } = await startRun([`Z-1,Unscoped component ${randomUUID()},Custom,1,EA,`]);
    const { context, page } = await open(browser, viewport, colorScheme);
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(`/sourcing/${runId}`);
      const busy = page.locator('[aria-busy="true"]');
      await expect(busy).toBeVisible();
      await expect(busy).toHaveCSS("animation-name", "none");
      await expectNoViolations(page, `planning ${colorScheme} ${viewport.label}`);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect(busy).not.toHaveCSS("animation-name", "none");
      await drainJobs(JOB_DEFINITIONS);
      await expect(page.getByText("No supplier requests to review")).toBeVisible();
      await expectNoViolations(page, `empty ${colorScheme} ${viewport.label}`);
    } finally {
      await context.close();
    }
  }
});

test("keyboard focus follows the specified order and stays visible below the sticky header", async ({ page }) => {
  const { runId } = await preparedRun();
  await page.setViewportSize({ width: 1280, height: 800 });
  const focused = () => page.evaluate(() => {
    const element = document.activeElement as HTMLElement;
    const style = getComputedStyle(element);
    const header = document.querySelector("header")!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return {
      name: (element.getAttribute("aria-label") ?? (element as HTMLInputElement).labels?.[0]?.querySelector("span")?.textContent ?? element.textContent ?? "").replace(/\s+/g, " ").trim(),
      outline: style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth),
      clear: box.top - parseFloat(style.outlineOffset) - parseFloat(style.outlineWidth) >= header.bottom && box.bottom <= innerHeight,
    };
  });
  const tabOrder = async (count: number) => {
    const order = [];
    for (let i = 0; i < count; i++) {
      await page.keyboard.press("Tab");
      const control = await focused();
      expect(control.outline, control.name).toBeGreaterThanOrEqual(2);
      expect(control.clear, control.name).toBe(true);
      order.push(control.name);
    }
    return order;
  };

  await page.goto(`/sourcing/${runId}`);
  await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Review suppliers" })).toHaveCSS("outline-style", "none");
  const queue = await tabOrder(13);
  expect(queue.slice(0, 3)).toEqual(["Search all suppliers", "Compare 0", "Review 2 RFQs"]);
  expect(queue.slice(3, 5).map((lot) => lot.replace(/(proposed|gap)$/, ""))).toEqual(
    expect.arrayContaining([expect.stringMatching(/^LightingReview $/), expect.stringMatching(/^Wire & cable2 $/)]));
  expect(queue.slice(5, 8)).toEqual(["How routing works", "Find another lighting supplier", "Accept one supplier"]);
  expect(queue[8]).toBe(name("Lumen Works"));
  for (const index of [8, 10]) expect(queue[index + 1]).toBe(`Save ${queue[index]} for comparison`);

  await page.getByRole("link", { name: "Search all suppliers", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Find suppliers" })).toBeFocused();
  expect(await tabOrder(12)).toEqual([
    "Open Suppliers", "Compare 0", "Review 2 RFQs", "Material lot", "Routing", "RFQ recipient", "Clear search & filters", "Routing rules",
    "Search directory", "Sort suppliers", "Show all lots", "Review lighting gap",
  ]);

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press("Shift+Tab");
    const control = await focused();
    if (control.name === "Back to review queue") break;
    expect(control.outline, control.name).toBeGreaterThanOrEqual(2);
    expect(control.clear, control.name).toBe(true);
  }
});

test("phone controls meet the coarse-pointer target size and both views reflow at 320px", async ({ browser }) => {
  const { runId } = await preparedRun();
  for (const width of [390, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 740 }, hasTouch: true });
    const page = await context.newPage();
    const smallTargets = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("a, button, input, select, summary")]
      .filter((element) => element.checkVisibility() && !element.closest("[inert], .sr-only") && getComputedStyle(element).display !== "inline")
      .map((element) => ({ element, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 1 && (box.height < 44 || box.width < 24))
      .map(({ element, box }) => `${(element.getAttribute("aria-label") ?? element.textContent ?? element.tagName).trim()} ${Math.round(box.width)}×${Math.round(box.height)}`));
    const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    try {
      await page.goto(`/sourcing/${runId}`);
      await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeVisible();
      expect(await smallTargets()).toEqual([]);
      expect(await overflow()).toBe(0);
      await page.getByRole("link", { name: "Search all suppliers", exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: /suppliers in Lighting$/ })).toBeVisible();
      await expect(page.getByRole("searchbox", { name: "Search directory" })).toHaveAttribute("placeholder", "Search suppliers");
      expect(await smallTargets()).toEqual([]);
      expect(await overflow()).toBe(0);
      for (const supplier of ["Lumen Works", "Alto Lighting", "Arc & Field Architectural Lighting Distributors"]) {
        await page.getByRole("button", { name: `Save ${name(supplier)} for comparison` }).click();
      }
      await page.getByRole("button", { name: /^Compare/ }).click();
      await expect(page.getByRole("dialog", { name: "Compare suppliers" })).toBeVisible();
      expect(await smallTargets()).toEqual([]);
      expect(await overflow()).toBe(0);
    } finally {
      await context.close();
    }
  }
});

test("control borders and the focus ring keep 3:1 non-text contrast in both themes", async ({ page }) => {
  await page.goto("/sourcing");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    const ratios = await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement("span"));
      const luminance = (token: string) => {
        probe.style.color = `var(--pier-${token})`;
        const [r, g, b] = getComputedStyle(probe).color.match(/[\d.]+/g)!.slice(0, 3).map((c) => Number(c) / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const ratio = (a: string, b: string) => {
        const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
        return Math.round(((high! + 0.05) / (low! + 0.05)) * 100) / 100;
      };
      return [["control", "panel"], ["control", "canvas"], ["control", "rail"], ["focus", "panel"], ["focus", "canvas"], ["focus", "rail"], ["focus", "warning-fill"]]
        .map(([fg, bg]) => ({ pair: `${fg}/${bg}`, ratio: ratio(fg!, bg!) }));
    });
    for (const { pair, ratio } of ratios) expect(ratio, `${colorScheme} ${pair}`).toBeGreaterThanOrEqual(3);
  }
});
