import { expect, test } from "@playwright/test";
import { expectPlainLanguage, holdMail, releaseMail, signInScreen } from "./run";

/**
 * The Live Pilot from the outside: how it looks when nothing has arrived, and — in PR B — what it
 * does with everything that follows. The suite runs in order because it is one run's life.
 *
 * The mailbox is held empty at the start, so the waiting state is a state the run is in rather than a
 * frame a test happens to catch.
 */
test.describe.configure({ mode: "serial" });

/**
 * Nothing the browser logs as an error is allowed on any screen: the framework's own red "Issues" badge in
 * front of a contractor is made of exactly these (a duplicate list key, a hydration mismatch, a failed script).
 */
const logged = new WeakMap<object, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  logged.set(page, errors);
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text().slice(0, 300)); });
  page.on("pageerror", (error) => errors.push(error.message.slice(0, 300)));
});
test.afterEach(({ page }) => {
  expect(logged.get(page) ?? [], "the browser logged errors").toEqual([]);
});

test.describe("signing in", () => {
  // Sign-in is the one screen a person meets before the pilot, and it is held to the same copy test:
  // a title, the code field, the button and one short line, and a plain sentence when it fails.
  test.use({ storageState: { cookies: [], origins: [] } });

  test("asks for one code and nothing else", async ({ page }) => {
    await signInScreen(page);
    await expect(page.getByRole("heading", { level: 1, name: "Live Pilot" })).toBeVisible();
    await expect(page.getByLabel("Pairing code")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    // Nothing about how the pilot is wired, and no way to ask for another code from here.
    await expectPlainLanguage(page);
    const text = await page.locator("body").innerText();
    expect(text).not.toMatch(/127\.0\.0\.1|localhost|loopback|operator|owner/i);
  });

  test("says a wrong code did not work, in one sentence", async ({ page }) => {
    await signInScreen(page);
    await page.getByLabel("Pairing code").fill("XXXXX-XXXXX-XXXXX-XXXXX");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("That code did not work. Check it and try again.")).toBeVisible();
    await expectPlainLanguage(page);
    await expect(page.getByLabel("Pairing code")).toBeVisible();
  });
});

test("the pilot waits for the inbox, with nothing to press", async ({ page }) => {
  await holdMail();
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "Live Pilot" })).toBeVisible();
  await expect(page.getByText("Pier is watching the inbox.")).toBeVisible();
  // Signing in lands here: no project list, no tabs, no workspace to find the pilot in.
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expect(page.getByText("Local workspace")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /check|refresh|sync/i })).toHaveCount(0);
  await expectPlainLanguage(page);
});

test("one notice says who wrote, which project it is and what Pier read", async ({ page }) => {
  await holdMail();
  await page.goto("/");
  await expect(page.getByText("Pier is watching the inbox.")).toBeVisible();
  await releaseMail();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("Job SUM-104")).toBeVisible();
  await expect(page.getByText(/From dana\.whitfield@halstead-pike\.example/)).toBeVisible();
  await expect(page.getByText("4 documents")).toBeVisible();
  await expect(page.getByText("1180 Kestrel Parkway, Summit Ridge, Colorado")).toBeVisible();
  await expect(page.getByText("Schematic design, about 60 percent complete")).toBeVisible();
  // The email itself is never on the screen.
  await expect(page.getByText("Cordelia asked us to get it to you")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Approve" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Not a project" })).toBeVisible();
  await expectPlainLanguage(page);
});

test("approving once creates the project with everything Pier read, and looks up the market", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Approve" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible();
  for (const heading of ["Packages", "Still needed", "Market research", "Documents"]) {
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  }
  await expect(page.getByText("1180 Kestrel Parkway, Summit Ridge, Colorado · Schematic design")).toBeVisible();
  await expect(page.getByText("Structural steel framing and steel deck")).toBeVisible();
  await expect(page.getByText("Project week 48 · 29 November 2027")).toBeVisible();
  await expect(page.getByText("Main electrical switchgear and distribution")).toBeVisible();
  await expect(page.getByText("Summit Ridge Development LLC")).toBeVisible();
  // What is still needed is what somebody owes by a week, and nothing that comments on the documents.
  await expect(page.getByText(/— .*· Project week \d+/i).first()).toBeVisible();
  await expect(page.getByText("The schedule gives no quantity and no supplier for any package.")).toHaveCount(0);
  await expect(page.getByText(/design narrative carries the open design items/)).toHaveCount(0);
  // A package that is only as mature as the job itself does not repeat the job's stage.
  await expect(page.getByText("schematic design", { exact: true })).toHaveCount(0);
  // A document name opens the original it names.
  await expect(page.getByRole("link", { name: "milestone-schedule.csv" })).toBeVisible();
  await expect(page.getByRole("link", { name: "milestone-schedule.pdf" })).toBeVisible();
  // Approve and Not a project are gone: the screen has nothing left to ask.
  await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
  // Research arrives by itself, dated, with its source.
  await expect(page.getByText("Colorado structural steel mill order lead times")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText("18 November 2026")).toBeVisible();
  await expectPlainLanguage(page);
});

test("the same screen keeps one project when the page is reloaded and two tabs are open", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible();
  const second = await context.newPage();
  await second.goto("/");
  await second.getByRole("heading", { name: "Summit Office Development" }).waitFor();
  // A second tab repeats nothing: the same one project, the same one notice, no second approval.
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toHaveCount(1);
  // The notice's own Approve is gone for good; the inquiry buttons that carry the same word are a
  // different action on a different card.
  await expect(second.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await second.close();
});

/**
 * Stage 4 to 7 of the same run: the inquiries Pier prepared, the answers it read by itself, the
 * schedule that moved, and the two records a person keeps. Nothing here opens the mail; every action
 * is one click on the one thing the screen says needs a person.
 */
const needsYou = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Needs you" });
const cardFor = (page: import("@playwright/test").Page, company: string) =>
  needsYou(page).locator("section", { hasText: company });

test("prepares an inquiry for every approved firm, with what it asks and when it wants an answer", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Summit Office Development" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Needs you" })).toBeVisible({ timeout: 120_000 });
  for (const company of ["Kestrel Iron Works LLC", "Ridgeline Steel Fabricators", "Coldwater Mechanical Systems",
    "Loomis Electric and Switchgear", "Northpeak Roofing and Envelope", "Vireo Glazing Systems"]) {
    await expect(needsYou(page).getByText(company, { exact: true })).toBeVisible();
  }
  // What it asks and when it wants an answer, in the words a job sheet uses — stated once above the
  // cards, because six inquiries asking the same five things do not need to say so six times.
  await expect(needsYou(page).getByText(/^Every request asks for lead time in weeks/)).toBeVisible();
  await expect(needsYou(page).getByText(/Reply asked by \d{1,2} [A-Z][a-z]+ \d{4}/)).toBeVisible();
  await expect(needsYou(page).getByText(/^Asks for /)).toHaveCount(0);
  // Nothing has left the building, so the log of trade inquiries is not on the screen yet.
  await expect(page.getByRole("region", { name: "Trade inquiries" })).toHaveCount(0);
  await expect(needsYou(page).getByRole("button", { name: "Approve and send" }).first()).toBeVisible();
  await expect(needsYou(page).getByRole("button", { name: "Edit" }).first()).toBeVisible();
  await expect(needsYou(page).getByRole("button", { name: "Reject" }).first()).toBeVisible();
  // The prepared email can be reviewed without opening the editor or sending it.
  const inquiry = cardFor(page, "Kestrel Iron Works LLC");
  const preview = inquiry.locator("details");
  await preview.getByText("View message").click();
  const message = preview.locator("p");
  await expect(message).toBeVisible();
  const draft = await message.textContent();
  expect(draft?.trim()).toBeTruthy();
  await inquiry.getByRole("button", { name: "Edit" }).click();
  await expect(inquiry.getByRole("textbox", { name: "Message" })).toHaveValue(draft!);
  await inquiry.getByRole("button", { name: "Cancel" }).click();
  // The email body is never on this screen, and neither is anything about the machinery behind it.
  await expect(page.getByText("Cordelia asked us to get it to you")).toHaveCount(0);
  await expectPlainLanguage(page);
});

test("approving sends the two steel requests, and the answers arrive without anyone reading them", async ({ page }) => {
  await page.goto("/");
  await expect(cardFor(page, "Kestrel Iron Works LLC")).toBeVisible({ timeout: 120_000 });
  await cardFor(page, "Kestrel Iron Works LLC").getByRole("button", { name: "Approve and send" }).click();
  await expect(cardFor(page, "Kestrel Iron Works LLC")).toHaveCount(0);
  await expect(page.getByText(/Sent · Sent/)).toHaveCount(0);
  await cardFor(page, "Ridgeline Steel Fabricators").getByRole("button", { name: "Approve and send" }).click();
  await page.reload();

  // The answers are read, recorded and compared by Pier: lead time, price with its basis, exclusions.
  await expect(page.getByRole("region", { name: "Answers" })).toBeVisible({ timeout: 120_000 });
  const answers = page.getByRole("region", { name: "Answers" });
  await expect(answers.getByText("Kestrel Iron Works LLC quoted 34 weeks.")).toBeVisible({ timeout: 120_000 });
  await expect(answers.getByText("Ridgeline Steel Fabricators quoted 32 weeks.")).toBeVisible();
  await expect(answers.getByText("Counted from release of approved shop drawings and mill order placement"))
    .toBeVisible();
  await expect(answers.getByText("USD 1240 per ton")).toBeVisible();
  await expect(answers.getByText(/The firms quoted on different bases or left out different work/)).toBeVisible();
  // The schedule states the week the plan puts each package on site, and the exposure against the need.
  const schedule = page.getByRole("region", { name: "Schedule" });
  await expect(schedule.getByText("Structural steel framing and steel deck")).toBeVisible();
  await expect(schedule.getByText("Lands in project week 50, 2 weeks past project week 48.")).toBeVisible();
  await expect(page.getByText("Project week 48 and need")).toHaveCount(0);
  await expect(page.getByText(/Sent · Sent/)).toHaveCount(0);
  await expectPlainLanguage(page);
});

test("one card says what changed, what it means, what is unknown and what Pier recommends", async ({ page }) => {
  // The first question Pier prepares is the one thing the screen asks for: it is sent, and the trade's
  // answer moves the steel from 34 to 40 weeks.
  await page.goto("/");
  const prepared = needsYou(page).locator("section", { hasText: "The question Pier would send" }).first();
  await expect(prepared.getByText("The question Pier would send")).toBeVisible({ timeout: 120_000 });
  await expect(prepared.getByText(/project week 50/)).toBeVisible();
  await prepared.getByRole("button", { name: "Approve and send" }).click();

  const card = needsYou(page);
  await expect(card.getByRole("heading", { name: "Structural steel framing and steel deck: project week 56" }))
    .toBeVisible({ timeout: 120_000 });
  await expect(card.getByText("What changed")).toBeVisible();
  await expect(card.getByText("Kestrel Iron Works LLC moved from 34 to 40 weeks: project week 50 becomes project week 56."))
    .toBeVisible();
  await expect(card.getByText("What it means")).toBeVisible();
  await expect(card.getByText(/8 weeks after it is needed in project week 48/).first()).toBeVisible();
  await expect(card.getByText("What is unknown")).toBeVisible();
  await expect(card.getByText(/The date is an estimate/).first()).toBeVisible();
  await expect(card.getByText("What Pier recommends")).toBeVisible();
  await expect(card.getByText(/confirm that in writing/).first()).toBeVisible();
  await expect(card.getByRole("button", { name: "Approve and send" })).toBeVisible();
  await expectPlainLanguage(page);

  // Approving that question brings the alternate mill answer, and the week moves once more.
  await card.getByRole("button", { name: "Approve and send" }).click();
  await expect(page.getByRole("region", { name: "Schedule" })
    .getByText("Lands in project week 52, 4 weeks past project week 48.")).toBeVisible({ timeout: 120_000 });
  // The change card is gone once the question that settled it has been answered.
  await expect(page.getByRole("heading", { name: /project week 56/ })).toHaveCount(0);
  // The answer now states the figure it moved from, and it cannot disagree with the schedule above it.
  await expect(page.getByRole("region", { name: "Answers" })
    .getByText("Kestrel Iron Works LLC quoted 36 weeks, down from 40.")).toBeVisible({ timeout: 120_000 });
  // An item closes because the trade answered it, not because the question went out: both questions have
  // now been answered, so nothing is left waiting and the section is not on the screen at all.
  await expect(page.getByText("Structural steel framing and steel deck · the capacity the trade stated"))
    .toHaveCount(0);
  await expectPlainLanguage(page);
});

test("the register exports as a file and the history is one page", async ({ page }) => {
  // The other four firms are approved and answer too, so the file and the history cover the whole job.
  await page.goto("/");
  for (const company of ["Coldwater Mechanical Systems", "Loomis Electric and Switchgear",
    "Northpeak Roofing and Envelope", "Vireo Glazing Systems"]) {
    await expect(cardFor(page, company)).toBeVisible({ timeout: 120_000 });
    await cardFor(page, company).getByRole("button", { name: "Approve and send" }).click();
    await expect(cardFor(page, company)).toHaveCount(0);
  }
  await page.reload();
  const answers = page.getByRole("region", { name: "Answers" });
  await expect(answers.getByText("Vireo Glazing Systems declined to quote.")).toBeVisible({ timeout: 180_000 });
  await expect(answers.getByText("Loomis Electric and Switchgear quoted 30 weeks.")).toBeVisible({ timeout: 120_000 });
  await expect(answers.getByText("Coldwater Mechanical Systems quoted 30 weeks.")).toBeVisible({ timeout: 120_000 });
  await expect(answers.getByText("Northpeak Roofing and Envelope quoted 22 weeks.")).toBeVisible({ timeout: 120_000 });
  await expectPlainLanguage(page);

  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Export register (CSV)" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^gc-register-.*\.csv$/);
  const stream = await file.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const csv = Buffer.concat(chunks).toString("utf8");
  const lines = csv.split("\r\n").filter(Boolean);
  expect(lines[0]).toBe("Package,Firm,Status,Need-by week,Lead time (weeks),Forecast week,Against the need,Stated as,"
    + "Not confirmed,Reply asked by,Reply received,Next action");
  // One row for each of the six firms asked, each with its own answer, and none unread.
  expect(lines).toHaveLength(7);
  expect(csv).not.toMatch(/not yet interpreted|Not read|approval|baseline|package relationship/i);
  const row = (firm: string) => lines.find((line) => line.includes(`,${firm},`))!;
  expect(row("Kestrel Iron Works LLC")).toMatch(/,Late,48,36,52,"Lands in project week 52, 4 weeks past project week 48\.",/);
  expect(row("Ridgeline Steel Fabricators")).toMatch(/,On time,48,32,48,"Lands in project week 48, in time\.",/);
  expect(row("Loomis Electric and Switchgear")).toMatch(/,Waiting on another package,56,30,,/);
  expect(row("Vireo Glazing Systems")).toMatch(/,Declined,58,,,/);

  await page.goto("/");
  await page.getByRole("link", { name: "History" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "History" })).toBeVisible();
  await expect(page.getByText("Job SUM-104")).toBeVisible();
  await expect(page.getByText(/Asked Kestrel Iron Works LLC about the/).first()).toBeVisible();
  await expect(page.getByText(/Kestrel Iron Works LLC answered\./).first()).toBeVisible();
  await expect(page.getByText("Vireo Glazing Systems declined to quote.")).toBeVisible();
  // What was asked and answered carries its day: a line without a date is a line nobody can place.
  const entries = page.locator("main li");
  const dates = page.getByText(/^\d{1,2} [A-Z][a-z]+ \d{4}$/);
  expect(await entries.count()).toBeGreaterThan(3);
  expect(await dates.count()).toBe(await entries.count());
  await expectPlainLanguage(page);
  if (process.env.PILOT_RENDER_DIR) {
    await page.screenshot({ path: `${process.env.PILOT_RENDER_DIR}/history.png`, fullPage: true });
    await page.goto("/");
    await page.screenshot({ path: `${process.env.PILOT_RENDER_DIR}/screen.png`, fullPage: true });
  }
});
