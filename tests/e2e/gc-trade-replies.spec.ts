import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type BrowserContext } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { intakeDemoActor, seedIntakeDemo } from "../../scripts/gc-intake-demo";
import { demoTradeReply } from "../../scripts/gc-trade-reply-demo";
import { closePool } from "../../src/server/db/pool";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { decideIntake, getIntakeReview } from "../../src/server/gc-intake/service";
import { getTradeReply, ingestSyntheticTradeReply } from "../../src/server/gc-intake/trade-replies";
import { getObjectStore } from "../../src/server/storage/object-store";
import { avery } from "../integration/helpers";
import { E2E_ORIGIN } from "./origin";

const identify = (context: BrowserContext, actor = intakeDemoActor) => context.addCookies([
  { name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: E2E_ORIGIN },
]);
test.beforeAll(loadLocalEnv);
test.afterAll(closePool);

async function inquiryFixture() {
  const { original, pending } = await seedIntakeDemo(`trade-reply-${randomUUID().slice(0, 8)}`);
  const prior = await getIntakeReview(intakeDemoActor, original);
  const intake = await getIntakeReview(intakeDemoActor, pending);
  await decideIntake(intakeDemoActor, pending, { kind: "link", projectId: prior.decision!.projectId!,
    proposalSha256: intake.proposalSha256, reason: "Fictional project link confirmed for receipt review." });
  const id = await approveInquiry(intakeDemoActor, pending, (await getInquiryReview(intakeDemoActor, pending)).sha256!);
  expect(await dispatchNextInquiry(intakeDemoActor)).toEqual({ id, status: "provider_accepted" });
  return getInquiryReview(intakeDemoActor, pending);
}

for (const width of [1280, 390]) {
  test(`shows matched reply facts and keeps quarantined evidence outside the project at ${width}px`, async ({ browser }) => {
    const inquiry = await inquiryFixture();
    const { mailboxId } = inquiry.receipt!;
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: "reduce",
      hasTouch: width === 390, isMobile: width === 390 });
    await identify(context);
    const page = await context.newPage();
    const capture = (name: string) => process.env.GC_REPLY_SCREENSHOTS ? page.screenshot({
      fullPage: true, style: "nextjs-portal { display: none }",
      path: join(process.env.GC_REPLY_SCREENSHOTS, `${name}-${width}.png`),
    }) : undefined;
    const path = `/gc-intake/${inquiry.source.id}/inquiry`;
    const store = getObjectStore();
    await page.goto(path);
    await expect(page.getByText("Awaiting simulated reply.", { exact: true })).toBeVisible();
    const quarantined = await ingestSyntheticTradeReply(store, intakeDemoActor, mailboxId, demoTradeReply(inquiry, true));
    expect(quarantined.quarantineReason).toBe("sender_mismatch");
    await page.reload();
    await expect(page.getByText("Awaiting simulated reply.", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Provisional reply register" })).toHaveCount(0);
    await page.goto(`/gc-intake/replies/${quarantined.id}`);
    await expect(page.getByText("Reply not linked", { exact: true })).toBeVisible();
    await expect(page.getByText(/The sender differs from the exact approved trade recipient/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Back to inquiry" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /Original reply/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Link|Attach/ })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture("quarantined");

    const matched = await ingestSyntheticTradeReply(store, intakeDemoActor, mailboxId, demoTradeReply(inquiry));
    expect(matched.quarantineReason).toBeNull();
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Accepted by simulator — no email delivered" })).toBeVisible();
    await expect(page.getByText("Awaiting simulated reply.", { exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Review matched reply" }).click();
    await expect(page.getByText("Simulated reply matched", { exact: true })).toBeVisible();
    await expect(page.getByText("Harbor Market Hall · BW-210", { exact: true })).toBeVisible();
    await expect(page.getByText("12 weeks", { exact: true })).toBeVisible();
    await expect(page.getByText("After approved submittals", { exact: true })).toBeVisible();
    await expect(page.getByText("Installation excluded", { exact: true })).toBeVisible();
    await expect(page.getByText("5 weeks", { exact: true })).toBeVisible();
    await expect(page.getByText("Commitment", { exact: true })).toBeVisible();
    await expect(page.getByText(/A reply does not close the inquiry/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await capture("register");
    await page.getByRole("link", { name: "View original reply and attachments" }).click();
    await expect(page.getByRole("heading", { name: "Synthetic reply evidence" })).toBeVisible();
    await expect(page.getByRole("link", { name: "lead-times.csv" })).toBeVisible();
    await capture("matched-evidence");
    const original = (await getTradeReply(intakeDemoActor, matched.id)).sources.find((item) => item.role === "email")!;
    await identify(context, avery);
    expect((await page.request.get(`/artifacts/${original.artifactId}`)).status()).toBe(404);
    for (const url of [path, `/gc-intake/replies/${matched.id}`, `/gc-intake/replies/${quarantined.id}`]) {
      await page.goto(url);
      await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
      await expect(page.getByText(/fictional-trade-reply/)).toHaveCount(0);
    }
    await context.close();
  });
}
