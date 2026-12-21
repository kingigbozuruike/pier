import { chromium } from "playwright";
const base = "http://127.0.0.1:3179";
const project = "00000000-0000-4000-c000-000000000001";
const out = process.argv[2] ?? "/tmp/renders";
const browser = await chromium.launch();
const shoot = async (name, width, height, run) => {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(`${base}/projects/${project}/gc/live`, { waitUntil: "networkidle" });
  await page.waitForTimeout(3500);
  if (run) await run(page);
  await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
  await page.close();
};
await shoot("inbox-1280", 1280, 1200);
await shoot("inbox-390", 390, 900);
await shoot("inbox-review-1280", 1280, 1200, async (page) => {
  await page.getByRole("button", { name: "Review this message" }).first().click();
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: "Read this message" }).click();
  await page.waitForTimeout(2500);
});
await shoot("reply-1280", 1280, 1200, async (page) => {
  await page.getByRole("button", { name: "Review reply" }).first().click();
  await page.waitForTimeout(400);
  await page.getByRole("button", { name: "Read this reply" }).click();
  await page.waitForTimeout(2500);
});
await browser.close();
console.log("done");
