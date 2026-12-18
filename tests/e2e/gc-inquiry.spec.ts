import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { intakeDemoActor, seedIntakeDemo } from "../../scripts/gc-intake-demo";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { decideIntake, getIntakeReview } from "../../src/server/gc-intake/service";
import type { MailEnvelope } from "../../src/server/mail/adapter";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { avery } from "../integration/helpers";
import { E2E_ORIGIN } from "./origin";

const identify = (context: BrowserContext, actor = intakeDemoActor) => context.addCookies([
  { name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: E2E_ORIGIN },
]);
const path = (id: string) => `/gc-intake/${id}/inquiry`;

test.beforeAll(loadLocalEnv);
test.afterAll(closePool);

async function linkedRevision() {
  const { original, pending } = await seedIntakeDemo(`inquiry-${randomUUID().slice(0, 8)}`);
  const prior = await getIntakeReview(intakeDemoActor, original);
  const revision = await getIntakeReview(intakeDemoActor, pending);
  await decideIntake(intakeDemoActor, pending, { kind: "link", projectId: prior.decision!.projectId!,
    proposalSha256: revision.proposalSha256, reason: "Synthetic project link confirmed for the inquiry test." });
  return pending;
}

for (const width of [1280, 390]) {
  test(`reviews and queues an exact simulation separately from worker acceptance at ${width}px`, async ({ browser }) => {
    const id = await linkedRevision();
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce",
      hasTouch: width === 390, isMobile: width === 390 });
    await identify(context);
    const page = await context.newPage();
    const capture = (name: string) => process.env.GC_INQUIRY_SCREENSHOTS ? page.screenshot({
      fullPage: name !== "approval", style: "nextjs-portal { display: none }",
      path: join(process.env.GC_INQUIRY_SCREENSHOTS, `${name}-${width}.png`),
    }) : undefined;
    await page.goto(`/gc-intake/${id}`);
    await page.getByRole("link", { name: "Review trade inquiry" }).click();
    await expect(page).toHaveURL(path(id));
    const trigger = page.getByRole("button", { name: "Review simulated inquiry" });
    await trigger.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Review exact inquiry" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close dialog" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect((await getInquiryReview(intakeDemoActor, id)).status).toBe("draft");

    await trigger.click();
    await expect(dialog.getByText(/estimating@steel-trade\.example\.invalid/)).toBeVisible();
    await expect(dialog.getByText("None", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/Please distinguish indicative estimates from commitments/)).toBeVisible();
    await expect(dialog.getByText("Not provided", { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture("approval");
    await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: "Approve and queue simulation" }).click();
    await expect(page.getByRole("heading", { name: "Queued for simulated dispatch" })).toBeFocused();
    await expect(page.getByText(/Approved by Morgan Ellis/)).toBeVisible();
    await capture("queued");
    expect(await dispatchNextInquiry(intakeDemoActor)).toMatchObject({ status: "provider_accepted" });
    await page.getByRole("link", { name: "Refresh status" }).click();
    await expect(page.getByRole("heading", { name: "Accepted by simulator — no email delivered" })).toBeVisible();
    await expect(page.getByText(/Awaiting simulated reply/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Retry|Resend/ })).toHaveCount(0);
    await capture("accepted");
    await context.close();
  });
}

test("stale review cannot approve changed mailbox content, and other tenants cannot access the receipt", async ({ page, context }) => {
  const id = await linkedRevision();
  await identify(context);
  await page.goto(path(id));
  await page.getByRole("button", { name: "Review simulated inquiry" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  const source = await getIntakeReview(intakeDemoActor, id);
  const { rows: [mailbox] } = await getPool().query<{ address: string }>("select address from sourcing_mailboxes where id = $1", [source.mailboxId]);
  try {
    await getPool().query("update sourcing_mailboxes set address = 'changed@gc.example.invalid' where id = $1", [source.mailboxId]);
    await dialog.getByRole("button", { name: "Approve and queue simulation" }).click();
    await expect(dialog.getByRole("alert")).toContainText("This inquiry changed. Review the current version before approving.");
    await expect(dialog.getByRole("link", { name: "Reload inquiry" })).toBeVisible();
    expect((await getInquiryReview(intakeDemoActor, id)).status).toBe("draft");
  } finally {
    await getPool().query("update sourcing_mailboxes set address = $2 where id = $1", [source.mailboxId, mailbox!.address]);
  }
  await identify(context, avery);
  await page.goto(path(id));
  await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
  await expect(page.getByText(/estimating@steel-trade\.example\.invalid/)).toHaveCount(0);
});

test("definitive simulation failure and unknown outcome remain distinct without retry controls", async ({ page, context }) => {
  await identify(context);
  for (const status of ["failed", "uncertain"] as const) {
    const id = await linkedRevision();
    const approved = await approveInquiry(intakeDemoActor, id, (await getInquiryReview(intakeDemoActor, id)).sha256!);
    const adapter = new SyntheticMailAdapter<MailEnvelope>({ byMessage: { [`gc-inquiry:${approved}`]: status } });
    expect(await dispatchNextInquiry(intakeDemoActor, adapter)).toEqual({ id: approved, status });
    await page.goto(path(id));
    await expect(page.getByRole("heading", { name: status === "failed" ? "Simulation failed" : "Simulation outcome unknown" })).toBeVisible();
    await expect(page.getByText(/Attempt recorded/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Retry|Resend|Approve/ })).toHaveCount(0);
    if (process.env.GC_INQUIRY_SCREENSHOTS) {
      await page.screenshot({ style: "nextjs-portal { display: none }",
        path: join(process.env.GC_INQUIRY_SCREENSHOTS, `${status}-desktop.png`) });
    }
  }
});
