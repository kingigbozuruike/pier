import { expect, test, type Locator, type Page } from "@playwright/test";

test.use({ javaScriptEnabled: false });

const supplier = "Cascade Rebar Supply (synthetic)";
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: true });

async function submit(page: Page, control: Locator, status = 200) {
  const path = new URL(page.url()).pathname;
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === "POST" && new URL(response.url()).pathname === path,
      { timeout: 10_000 },
    ),
    control.click(),
  ]);
  expect(response.request().headers()).not.toHaveProperty("next-action");
  expect(response.status()).toBe(status);
}

async function draft(page: Page) {
  await page.goto("/");
  await page.getByRole("link", { name: /Riverside/ }).first().click();
  await submit(page, button(page, "Create package"));
  await expect(page.getByText("Enter a package name")).toBeVisible();
  await page.getByLabel("Package name").fill(`Synthetic native forms ${Date.now()}`);
  await submit(page, button(page, "Create package"), 303);
  await page.waitForURL(/\/packages\/[0-9a-f-]{36}$/);
  return page.url();
}

async function details(page: Page) {
  await page.getByLabel("Currency").selectOption("USD");
  await page.getByLabel("Need-by date").fill("2099-03-01");
  await page.getByLabel("Delivery basis").selectOption("supplier_pickup");
  await submit(page, button(page, "Save details"));
  await expect(page.getByText("Details saved")).toBeVisible();
}

async function importLines(page: Page, checkRejection = false) {
  await page.getByLabel("Takeoff file").setInputFiles("tests/fixtures/takeoff-synthetic.csv");
  await submit(page, button(page, "Upload takeoff"), 303);
  const add = button(page, /^Add \d+ lines? to the package$/);
  if (checkRejection) {
    const quantity = page.locator("#map-quantity");
    const value = await quantity.inputValue();
    await quantity.selectOption("");
    await submit(page, add);
    await expect(quantity).toHaveAttribute("aria-invalid", "true");
    await quantity.selectOption(value);
  }
  await submit(page, add, 303);
  await expect(page.getByRole("switch").first()).toBeVisible();
}

async function reviewScope(page: Page, checkRejection = false) {
  const review = button(page, "Review and lock scope");
  if (checkRejection) {
    await submit(page, review);
    await expect(page.getByText("Confirm the scope is ready to send to suppliers")).toBeVisible();
  }
  await page.locator('input[name="okToSource"]').check();
  await submit(page, review, 303);
  await expect(page.getByText("Scope reviewed and locked")).toBeVisible();
}

async function staleVersion(page: Page, control: Locator) {
  await control.locator("xpath=ancestor::form").locator('input[name="expectedVersion"]').evaluate((input: HTMLInputElement) => {
    input.value = "-1";
  });
  await submit(page, control);
  await expect(page.getByRole("alert").filter({ hasText: "Reload" })).toBeVisible();
}

test("native package forms return validation and save or start revisions", async ({ page }, testInfo) => {
  await draft(page);
  await page.getByLabel("Package name").fill("");
  await submit(page, button(page, "Save details"));
  await expect(page.getByLabel("Package name")).toHaveAccessibleDescription("Enter a package name");
  await page.screenshot({ path: testInfo.outputPath("nojs-save-details.png"), fullPage: true });
  await page.getByLabel("Package name").fill("Synthetic corrected draft");
  await details(page);
  await importLines(page, true);
  const line = page.getByRole("switch", { name: "Line 1 in scope" });
  await staleVersion(page, line);
  await submit(page, line);
  await expect(line).not.toBeChecked();
  await submit(page, line);
  await expect(line).toBeChecked();
  await reviewScope(page, true);
  await submit(page, button(page, "Start a new revision"), 303);
  await expect(button(page, "Save details")).toBeVisible();
});

test("native RFQ and quote forms return validation and support recording a decision", async ({ page, browser }, testInfo) => {
  const packageUrl = await draft(page);
  await details(page);
  await importLines(page);
  await reviewScope(page);

  const create = button(page, "Start RFQ draft");
  await submit(page, create);
  await expect(page.getByText("Choose a supplier from the list")).toBeVisible();
  await page.getByLabel("Supplier").selectOption({ label: supplier });
  await submit(page, create, 303);
  await page.waitForURL(/\/rfqs\/[0-9a-f-]{36}$/);
  const rfqUrl = page.url();
  const save = button(page, "Save draft");
  await staleVersion(page, save);
  await submit(page, save);
  await expect(page.getByText("Draft saved")).toBeVisible();
  const finalise = button(page, "Finalise wording");
  await staleVersion(page, finalise);
  await submit(page, finalise);

  await page.goto("/suppliers");
  const recipient = page.getByRole("listitem").filter({ hasText: "priya.nair@cascade-rebar.example" });
  await submit(page, recipient.getByRole("button", { name: "Archive" }));
  await expect(recipient.getByRole("alert")).toContainText("This contact is the recipient of an RFQ that is ready to send");
  await page.goto(rfqUrl);

  const reopen = button(page, "Reopen to edit");
  await staleVersion(page, reopen);
  await submit(page, reopen);
  await expect(finalise).toBeVisible();

  await page.goto(packageUrl);
  await submit(page, button(page, "Start a new revision"), 303);
  await reviewScope(page);
  await page.goto(rfqUrl);
  const update = button(page, /Update to scope revision 2/);
  await staleVersion(page, update);
  await submit(page, update);
  await expect(update).toHaveCount(0);
  await submit(page, finalise);

  const sent = button(page, "Mark as sent");
  await submit(page, sent);
  await expect(page.getByText("Enter the date and time you sent it")).toBeVisible();
  // Match the minute precision of the date picker without enabling the app's date-conversion JavaScript.
  await page.locator('input[name="sentAt"]').evaluate((input: HTMLInputElement) => {
    const time = new Date();
    time.setUTCSeconds(0, 0);
    input.value = time.toISOString();
  });
  await sent.locator("xpath=ancestor::form").getByRole("checkbox").check();
  await submit(page, sent);
  await expect(page.getByRole("heading", { name: "Supplier reply" })).toBeVisible();

  const setup = await browser.newPage({ javaScriptEnabled: true, timezoneId: "UTC" });
  let quoteUrl: string;
  try {
    await setup.goto(rfqUrl);
    const replyTime = setup.locator("#reply-at");
    for (let attempt = 0; attempt < 60 && !(await replyTime.inputValue()); attempt++) {
      await button(setup, "Just now").click();
      await setup.waitForTimeout(100);
    }
    await expect(replyTime).not.toHaveValue("");
    await setup.getByLabel("Told to me directly, for example by phone").check();
    await setup.locator("[id$='-ref']").fill("Synthetic quote fixture");
    await button(setup, "Record reply and enter quote").click();
    await setup.waitForURL(/\/quotes\/[0-9a-f-]{36}$/, { timeout: 10_000 });
    quoteUrl = setup.url();
    await setup.getByLabel("Valid until").fill("2099-01-31");
    await setup.getByLabel("Tax basis").selectOption("exclusive");
    await button(setup, "Start with one row per requested line").click();
    for (const input of await setup.getByLabel("Unit price", { exact: true }).all()) await input.fill("2");
    for (const key of ["tax", "fees", "discount"]) await setup.locator(`#q-${key}Status`).selectOption("not_applicable");
    await setup.locator("#q-leadTimeDays").fill("14");
    await setup.locator("#q-leadTimeTrigger").selectOption("after_order");
    await button(setup, "Save quote").click();
    await expect(setup.getByText("Quote saved")).toBeVisible();
  } finally {
    await setup.close();
  }

  await page.goto(quoteUrl);
  const sendForReview = button(page, "Send for review");
  await staleVersion(page, sendForReview);
  await submit(page, sendForReview);
  await staleVersion(page, reopen);
  await submit(page, reopen);
  await submit(page, sendForReview);
  const markReviewed = button(page, "Mark as reviewed");
  const confirmed = page.getByLabel("I checked these values against the supplier's quote.");
  await submit(page, markReviewed);
  await expect(confirmed).toHaveAttribute("aria-invalid", "true");
  await confirmed.check();
  await submit(page, markReviewed);
  await expect(page.getByText("Reviewed", { exact: true }).first()).toBeVisible();

  await page.goto(`${packageUrl}/comparison`);
  const record = button(page, "Record decision");
  const choice = page.getByRole("radio", { name: /^(Recommend|Choose) Cascade Rebar Supply/ });
  await expect(choice).toHaveAccessibleName(/Recorded as an override/);
  await choice.check();
  await submit(page, record);
  const rationale = page.getByLabel("Why you are overriding the comparison");
  await expect(rationale).toHaveAccessibleDescription("Give your reasons");
  const reason = "Synthetic override: freight to be verified & tracked";
  await rationale.fill(reason);

  const comparisonPath = new URL(page.url()).pathname;
  const navigationQueries: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.isNavigationRequest() && url.pathname.startsWith(comparisonPath)) navigationQueries.push(url.search);
  });
  await page.locator('input[name="inputVersion"]').evaluate((input: HTMLInputElement) => { input.value = "stale"; });
  await submit(page, record);
  await expect(page.getByRole("alert")).toContainText(/Reload to (see the current comparison|review it)/);
  await expect(page.getByRole("heading", { name: "Recorded decisions" })).toHaveCount(0);
  await expect(rationale).toHaveValue(reason);
  await expect(choice).toBeChecked();

  await submit(page, record, 303);
  await expect(page).toHaveURL(/\/comparison\/[0-9a-f-]{36}\?recorded=1$/);
  expect(navigationQueries).toEqual(["", "", "?recorded=1"]);
  await expect(page.getByText("Decision recorded", { exact: true })).toBeVisible();
  await expect(page.getByText(`Supplier chosen as an override: ${supplier}`, { exact: true })).toBeVisible();
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("nojs-decision-saved.png"), fullPage: true });
  await page.reload();
  await expect(page.getByText(reason, { exact: true })).toBeVisible();

  await page.goto(rfqUrl);
  await submit(page, button(page, "Start a new revision"), 303);
  await expect(save).toBeVisible();
});

test("native identity switcher posts and persists the selected buyer", async ({ page }) => {
  await page.goto("/");
  const buyer = page.getByLabel("Synthetic buyer");
  const other = await buyer.locator("option").filter({ hasText: "Southgate" }).getAttribute("value");
  await buyer.selectOption(other!);
  await expect(page.getByRole("banner").getByText("Northbank Builders (synthetic)", { exact: true })).toBeVisible();
  await submit(page, button(page, "Switch buyer"), 303);
  await expect(page.getByRole("banner").getByText("Southgate Construction (synthetic)", { exact: true })).toBeVisible();
  await page.reload();
  await expect(buyer).toHaveValue(other!);
});

test("native supplier contact forms return validation and save changes", async ({ page }) => {
  await page.goto("/suppliers");
  const supplierName = `Synthetic native supplier ${Date.now()}`;
  await page.getByLabel("Supplier name").fill(supplierName);
  await submit(page, button(page, "Add supplier"));
  const card = page.locator("section").filter({ has: page.getByRole("heading", { name: supplierName, exact: true }) });
  const add = card.getByRole("button", { name: "Add contact" });
  await submit(page, add);
  await expect(card.getByLabel("Contact name")).toHaveAttribute("aria-invalid", "true");
  await card.getByLabel("Contact name").fill("Synthetic native contact");
  await card.getByLabel("Email").fill("contact@example.test");
  await submit(page, add);
  const contact = card.getByRole("listitem").filter({ hasText: "Synthetic native contact" });
  await contact.getByText("Edit", { exact: true }).click();
  await contact.getByLabel("Email").fill("invalid");
  await submit(page, contact.getByRole("button", { name: "Save contact" }));
  await expect(contact.getByLabel("Email")).toHaveAttribute("aria-invalid", "true");
  await contact.getByText("Edit", { exact: true }).click();
  await contact.getByLabel("Email").fill("updated@example.test");
  await submit(page, contact.getByRole("button", { name: "Save contact" }));
  await expect(contact.getByText("updated@example.test")).toBeVisible();
  await submit(page, contact.getByRole("button", { name: "Archive" }));
  await expect(contact.getByText("Archived")).toBeVisible();
  await submit(page, contact.getByRole("button", { name: "Restore" }));
  await expect(contact.getByText("Archived")).toHaveCount(0);
});
