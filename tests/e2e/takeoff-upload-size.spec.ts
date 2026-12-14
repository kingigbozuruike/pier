import { expect, test } from "@playwright/test";

test("oversized takeoff stays on the draft and can be replaced", async ({ page }, testInfo) => {
  await page.goto("/");
  await page.getByRole("link", { name: /Riverside/ }).first().click();
  const name = `Synthetic 13 MiB takeoff upload ${Date.now()}`;
  await page.getByLabel("Package name").fill(name);
  await page.getByRole("button", { name: "Create package" }).click();
  await page.waitForURL(/\/packages\/[0-9a-f-]{36}$/);
  const packageUrl = page.url();
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });

  const file = page.getByLabel("Takeoff file");
  const upload = page.getByRole("button", { name: "Upload takeoff" });
  const csv = Buffer.alloc(13 * 1024 * 1024, "Pipe,1,EA\n");
  csv.write("Description,Qty,Unit\n");
  await file.setInputFiles({ name: "synthetic-13MiB.csv", mimeType: "text/csv", buffer: csv });
  await upload.click();

  await expect(file).toHaveAccessibleDescription("The file is larger than the 2 MB limit");
  await expect(file).toHaveAttribute("aria-invalid", "true");
  await expect(upload).toBeEnabled();
  await expect(page).toHaveURL(packageUrl);
  expect(posts).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath("fixed-13MiB.png"), fullPage: true });

  await file.setInputFiles("tests/fixtures/takeoff-synthetic.csv");
  await upload.click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}$/);
});
