import { expect, test, type Page } from "@playwright/test";

const SIZE_ERROR = "The file is larger than the 2 MB limit";

async function createDraft(page: Page, name: string) {
  await page.goto("/");
  await page.getByRole("link", { name: /Riverside/ }).first().click();
  await page.getByLabel("Package name").fill(`${name} ${Date.now()}`);
  await page.getByRole("button", { name: "Create package" }).click();
  await page.waitForURL(/\/packages\/[0-9a-f-]{36}$/);
  return page.url();
}

function syntheticCsv(mib: number) {
  const buffer = Buffer.alloc(mib * 1024 * 1024, "Pipe,1,EA\n");
  buffer.write("Description,Qty,Unit\n");
  return { name: `synthetic-${mib}MiB.csv`, mimeType: "text/csv", buffer };
}

test("oversized takeoff stays on the draft and can be replaced", async ({ page }, testInfo) => {
  const packageUrl = await createDraft(page, "Synthetic 13 MiB takeoff upload");
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });

  const file = page.getByLabel("Takeoff file");
  const upload = page.getByRole("button", { name: "Upload takeoff" });
  await file.setInputFiles(syntheticCsv(13));
  await upload.click();

  await expect(file).toHaveAccessibleDescription(SIZE_ERROR);
  await expect(file).toHaveAttribute("aria-invalid", "true");
  await expect(upload).toBeEnabled();
  await expect(page).toHaveURL(packageUrl);
  expect(posts).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath("fixed-13MiB.png"), fullPage: true });

  await file.setInputFiles("tests/fixtures/takeoff-synthetic.csv");
  await upload.click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}$/);
});

test.describe("native takeoff submission", () => {
  test.use({ javaScriptEnabled: false });

  test("redirects a 13 MiB upload back to the draft with a field error", async ({ page }, testInfo) => {
    const packageUrl = await createDraft(page, "Synthetic 13 MiB takeoff upload without JavaScript");
    const file = page.getByLabel("Takeoff file");
    const upload = page.getByRole("button", { name: "Upload takeoff" });
    await file.setInputFiles(syntheticCsv(13));
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === packageUrl && r.request().method() === "POST"),
      upload.click(),
    ]);

    expect(response.status()).toBe(303);
    await expect(file).toHaveAccessibleDescription(SIZE_ERROR);
    await expect(file).toHaveAttribute("aria-invalid", "true");
    await expect(upload).toBeEnabled();
    await expect(page).toHaveURL(`${packageUrl}?takeoffError=too-large`);
    await page.screenshot({ path: testInfo.outputPath("fixed-nojs-13MiB.png"), fullPage: true });

    await file.setInputFiles("tests/fixtures/takeoff-synthetic.csv");
    await upload.click();
    await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}$/);
  });
});

test("rejects oversized direct server action POSTs", async ({ page, request }) => {
  const packageUrl = await createDraft(page, "Synthetic direct takeoff requests");
  await page.reload();
  const encodedAction = await page.locator('form:has(#file) input[name^="$ACTION_"][name$=":0"]').inputValue();
  const { id } = JSON.parse(encodedAction);
  expect(id).toMatch(/^[a-f0-9]{40,}$/);
  const headers = { "next-action": id };
  const [, , projectId, , packageId] = new URL(packageUrl).pathname.split("/");
  const args = JSON.stringify([projectId, packageId, { ok: false }, "$K1"]);

  for (const mib of [13, 32]) {
    const response = await request.post(packageUrl, { headers, multipart: { "0": args, "_1_file": syntheticCsv(mib) } });
    expect(response.status()).toBe(413);
    expect(await response.json()).toEqual({ fieldErrors: { file: SIZE_ERROR } });
  }

  const boundary = "synthetic-test";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="0"\r\n\r\n${args}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="_1_file"; filename="synthetic.csv"\r\n\r\n`,
      ));
      const chunk = Buffer.alloc(1024 * 1024, "a");
      for (let i = 0; i < 13; i++) controller.enqueue(chunk);
      controller.enqueue(Buffer.from(`\r\n--${boundary}--\r\n`));
      controller.close();
    },
  });
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
    body: stream,
    duplex: "half",
  };
  const response = await fetch(packageUrl, init);
  expect(response.status).toBe(411);
  expect(await response.text()).toBe("Content-Length is required");
});
