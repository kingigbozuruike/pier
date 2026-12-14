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

function syntheticCsv(mib: number, extraBytes = 0) {
  const buffer = Buffer.alloc(mib * 1024 * 1024 + extraBytes, "Pipe,1,EA\n");
  buffer.write("Description,Qty,Unit\n");
  return { name: `synthetic-${mib}MiB.csv`, mimeType: "text/csv", buffer };
}

function validCsvAtLimit() {
  const rows = 1500;
  const header = "Description,Qty,Unit,Notes\n";
  const prefix = "Pipe,1,EA,";
  const noteBytes = 2 * 1024 * 1024 - header.length - rows * (prefix.length + 1);
  const lines = Array.from({ length: rows }, (_, index) => {
    const length = Math.floor(noteBytes / rows) + (index < noteBytes % rows ? 1 : 0);
    return `${prefix}${"a".repeat(length)}\n`;
  });
  return { name: "synthetic-2MiB.csv", mimeType: "text/csv", buffer: Buffer.from(header + lines.join("")) };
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

  for (const [mib, extraBytes] of [[3, 0], [2, 1], [11, 0], [13, 0], [32, 0]] as const) {
    const size = extraBytes ? `${mib} MiB plus one byte` : `${mib} MiB`;
    test(`redirects a ${size} upload back to the draft with a field error`, async ({ page }, testInfo) => {
      const packageUrl = await createDraft(page, `Synthetic ${size} takeoff upload without JavaScript`);
      const file = page.getByLabel("Takeoff file");
      const upload = page.getByRole("button", { name: "Upload takeoff" });
      await file.setInputFiles(syntheticCsv(mib, extraBytes));
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url() === packageUrl && r.request().method() === "POST", { timeout: 10_000 }),
        upload.click(),
      ]);

      expect(response.status()).toBe(303);
      await expect(file).toHaveAccessibleDescription(SIZE_ERROR);
      await expect(file).toHaveAttribute("aria-invalid", "true");
      await expect(upload).toBeEnabled();
      await expect(page).toHaveURL(`${packageUrl}?takeoffError=too-large`);
      if (mib === 3 || mib === 13) {
        await page.screenshot({ path: testInfo.outputPath(`fixed-nojs-${mib}MiB.png`), fullPage: true });
      }

      await file.setInputFiles(mib === 3 ? validCsvAtLimit() : "tests/fixtures/takeoff-synthetic.csv");
      await upload.click();
      await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}$/);
    });
  }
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

  const csv = syntheticCsv(3);
  const multipart = new FormData();
  multipart.append("_1_file", new Blob([new Uint8Array(csv.buffer)], { type: csv.mimeType }), csv.name);
  multipart.append("0", args);
  const underTransportLimit = await request.post(packageUrl, { headers, multipart });
  expect(underTransportLimit.status()).toBe(200);
  expect(await underTransportLimit.text()).toContain(SIZE_ERROR);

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
