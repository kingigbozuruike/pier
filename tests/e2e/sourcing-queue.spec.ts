import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { closePool, getPool } from "../../src/server/db/pool";
import { configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getObjectStore } from "../../src/server/storage/object-store";
import { saveContact } from "../../src/server/suppliers/service";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { electricalJob } from "../fixtures/sourcing/harness";
import { avery } from "../integration/helpers";

test.beforeAll(loadLocalEnv);
test.afterAll(closePool);

async function startQueue(description: string, packageName: string, rows: string[]) {
  return startSourcingFromTakeoff(getObjectStore(), avery, electricalJob({
    jobReference: `QUEUE-UI-${randomUUID()}`, projectName: description, packageName,
    needBy: "2099-03-15", responseDue: "2099-03-01",
  }), { filename: "queue-synthetic.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\n${rows.join("\n")}\n`) });
}

test("queue explains routing, accepts and undoes coverage, and guards a frozen batch when a recipient changes", async ({ page }) => {
  const tag = randomUUID().slice(0, 8);
  const lighting = `queue.lighting.${tag}`;
  const wire = `queue.wire.${tag}`;
  await importSupplierDirectory(avery, {
    categories: [{ code: lighting, name: "Lighting", terms: [`LED troffer ${tag}`] }, { code: wire, name: "Wire & cable", terms: [`Copper cable ${tag}`] }],
    suppliers: [
      { name: `Lumen Works (${tag})`, capabilities: [{ category: lighting }, { category: wire }], servicePostalPrefixes: ["787"],
        contacts: [{ name: "Ana Ruiz", email: `ana-${tag}@lumen.example`, rfqDefault: true }] },
      { name: `Copperline (${tag})`, capabilities: [{ category: wire }], servicePostalPrefixes: ["787"],
        contacts: [{ name: "Sol Hart", email: `sol-${tag}@copperline.example`, rfqDefault: true }] },
      { name: `Alto Lighting (${tag})`, capabilities: [{ category: lighting }], servicePostalPrefixes: ["750"],
        contacts: [{ name: "Sara Finn", email: `sara-${tag}@alto.example`, rfqDefault: true }] },
    ],
  });
  const mailbox = await configureSourcingMailbox(avery, { address: `queue-ui-${tag}@buyer.example`, displayName: "Queue review fixture", enabled: true });
  try {
    const { runId, projectId, packageId } = await startQueue("Juniper Library (synthetic)", "Electrical rough-in", [
      `E-1,LED troffer ${tag},4000K,48,EA,`,
      `E-2,Copper cable ${tag},THHN,24,FT,`,
      "E-3,Unclassified bracket,Custom,5,EA,",
    ]);
    await drainJobs(JOB_DEFINITIONS);
    const prepared = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    const path = `/sourcing/${runId}`;
    await page.goto(`/projects/${projectId}/packages/${packageId}`);
    await page.getByRole("link", { name: "Sourcing run", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const directory = page.getByRole("link", { name: "Search all suppliers", exact: true });
    await expect(directory).toBeVisible();
    await expect(directory.getByText("Search all", { exact: true })).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 800 });
    const lightingLot = page.getByRole("button", { name: /Lighting Review gap/ });
    await expect(lightingLot).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("region", { name: "Lighting supplier review" })).toContainText("48 EA");
    await page.getByRole("button", { name: /Wire & cable 2 proposed/ }).click();
    await expect(page.getByRole("region", { name: "Wire & cable supplier review" })).toContainText("24 FT");
    await lightingLot.click();
    const excluded = page.getByRole("button", { name: `Alto Lighting (${tag})`, exact: true });
    await excluded.click();
    const evidence = page.getByRole("dialog", { name: `Alto Lighting (${tag})` });
    await expect(evidence.getByRole("heading", { name: `Alto Lighting (${tag})` })).toBeFocused();
    await expect(evidence).toContainText("Does not deliver to the site's postal area");
    await expect(evidence).toContainText("750");
    await expect(evidence).toContainText("not an RFQ recipient");
    await page.keyboard.press("Escape");
    await expect(excluded).toBeFocused();

    const review = page.getByRole("button", { name: "Review 2 RFQs" });
    const dialog = page.getByRole("dialog", { name: "One batch approval" });
    const approve = dialog.getByRole("button", { name: "Approve 2 synthetic RFQs" });
    await review.click();
    await expect(dialog.getByRole("heading", { name: "One batch approval" })).toBeFocused();
    await dialog.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
    await expect(approve).toBeDisabled();
    await expect(dialog.getByText("Not in this batch")).toBeVisible();
    const gapText = "Takeoff row 4: Unclassified bracket matches no material category.";
    const blocked = page.getByRole("region", { name: "Blocked scope" });
    await expect(blocked).toContainText(gapText);
    await expect(blocked).not.toContainText("source row");
    await dialog.getByRole("button", { name: gapText, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(blocked).toBeFocused();
    await review.click();
    await dialog.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
    await dialog.getByRole("button", { name: /Prices will have little or no competition/ }).click();
    const warning = page.getByRole("region", { name: "Thin supplier coverage" });
    await expect(warning).toBeFocused();
    await warning.getByRole("button", { name: "Accept one supplier" }).click();
    await page.getByRole("button", { name: "Undo" }).click();
    await warning.getByRole("button", { name: "Accept one supplier" }).click();
    await expect(page.getByRole("heading", { name: "Single source accepted" })).toBeVisible();
    await review.click();
    await expect(dialog.locator("summary").filter({ hasText: /Lumen Works/ })).toContainText("2 lines");
    await expect(dialog.locator("summary").filter({ hasText: /Alto Lighting/ })).toHaveCount(0);
    await dialog.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
    await expect(approve).toBeEnabled();

    const item = prepared.items.find((i) => i.contact_name === "Ana Ruiz")!;
    await saveContact(avery, item.supplier_id, item.contact_id, { name: "Ana Ruiz", email: `replacement-${tag}@lumen.example` });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() === "POST") await hold;
      await route.continue();
    });
    try {
      await approve.click();
      await expect(dialog.getByRole("button", { name: "Approving…" })).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "Close dialog" })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
    } finally {
      release();
    }
    const error = dialog.getByRole("alert");
    await expect(error).toBeFocused();
    await expect(error).toContainText("An RFQ or recipient has changed; prepare and review the batch again");
    await expect(error).toContainText("Nothing was approved.");
    expect((await getPool().query("select id from outbound_messages where run_id = $1", [runId])).rows).toEqual([]);

    await dialog.getByRole("button", { name: "Close dialog" }).click();
    await expect(review).toBeFocused();
    await review.click();
    await expect(error).toBeFocused();
    await expect(approve).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("link", { name: "Search all suppliers", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Find suppliers" })).toBeFocused();
    await review.click();
    await expect(error).toBeFocused();
    await expect(error).toContainText("Nothing was approved.");
    await expect(approve).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("link", { name: "Back to review queue" }).click();
    await expect(page.getByRole("heading", { name: "Review suppliers" })).toBeFocused();
    await review.click();
    await expect(error).toBeFocused();
    await expect(approve).toHaveCount(0);

    const replacement = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
    await dialog.getByRole("button", { name: "Reload batch" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(review).toBeFocused();
    await review.click();
    await expect(dialog.getByText(`replacement-${tag}@lumen.example`, { exact: false })).toBeVisible();
    await expect(approve).toBeDisabled();
    await dialog.getByRole("checkbox", { name: /I reviewed every recipient/ }).check();
    await dialog.locator("form").evaluate((form) => form.addEventListener("formdata", (event) => {
      (event as FormDataEvent).formData.set("requestId", "invalid-timing-id");
    }, { once: true }));
    await approve.click();
    const receipt = page.getByRole("dialog", { name: "Approval recorded" });
    await expect(receipt.getByRole("status")).toContainText("2 RFQs were queued");
    await expect(page.getByText("Nothing was approved.")).toHaveCount(0);
    await receipt.getByRole("button", { name: "Continue to run" }).click();
    await expect(review).toHaveCount(0);
    await expect(page.getByRole("button", { name: "View approval" })).toBeVisible();
    const { rows: outbound } = await getPool().query("select approval_id from outbound_messages where run_id = $1", [runId]);
    expect(outbound).toEqual([{ approval_id: replacement.approvalId }, { approval_id: replacement.approvalId }]);
    const { rows: touchpoints } = await getPool().query("select id from sourcing_human_touchpoints where run_id = $1 and kind = 'batch_approval'", [runId]);
    expect(touchpoints).toEqual([]);
  } finally {
    await configureSourcingMailbox(avery, { ...mailbox, enabled: false });
  }
});

test("planning hides batch actions; an empty run links to recovery", async ({ page }) => {
  const { runId } = await startQueue("Juniper Library (synthetic)", "Unrecognised scope", [`Z-1,Unscoped component ${randomUUID()},Custom,1,EA,`]);
  await page.goto(`/sourcing/${runId}`);
  await expect(page.getByRole("status")).toContainText("Planning suppliers for 1 line");
  await expect(page.locator('[aria-busy="true"]')).toBeVisible();
  await expect(page.getByRole("button", { name: /^Review \d+ RFQ/ })).toHaveCount(0);
  await drainJobs(JOB_DEFINITIONS);
  await expect(page.getByText("No supplier requests to review")).toBeVisible();
  await expect(page.getByRole("link", { name: "open Suppliers", exact: true }).first()).toHaveAttribute("href", "/suppliers");
});
