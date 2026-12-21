import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext } from "@playwright/test";
import { loadLocalEnv } from "../../scripts/env";
import { intakeDemoActor, requireLocalIntakeDemo } from "../../scripts/gc-intake-demo";
import { summitDeckBaseline, summitSteelBaseline } from "../../scripts/gc-workspace-demo";
import { closePool, withTx } from "../../src/server/db/pool";
import { approveDecisionDraft, authorizeSyntheticFollowupParticipant, createDecisionDraft } from "../../src/server/gc-intake/decision-approval";
import { closeFollowup, dispatchFollowupAttempt, queueFollowupAttempt } from "../../src/server/gc-intake/followup-result";
import { appendForecastRevision, createForecastBaseline } from "../../src/server/gc-intake/forecast-history";
import { dispatchNextInquiry, getInquiryReview } from "../../src/server/gc-intake/inquiry";
import { getIntakeReview, ingestSyntheticFixture, type SyntheticMailboxFixture } from "../../src/server/gc-intake/service";
import { getInquiryRegister, ingestSyntheticTradeReply, type SyntheticTradeReply } from "../../src/server/gc-intake/trade-replies";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { getObjectStore } from "../../src/server/storage/object-store";
import { E2E_ORIGIN } from "./origin";

/**
 * One continuous MVP path in the browser: a fictional project email becomes an intake receipt,
 * the operator creates the project, the provisional package sheet reaches the register, the
 * exact trade inquiry is approved, the simulated send is accepted, the reply is reviewed, the
 * forecast revisions move to week 56 behind the week-48 need, the follow-up closes on the
 * matched reply, and the workspace register, its CSV, the reply clock and the closed live gate
 * all read the same records. Synthetic fixtures only: no provider, model, send or spend call.
 */

const actor = intakeDemoActor;
const identify = (context: BrowserContext) => context.addCookies([
  { name: "pier_local_identity", value: `${actor.userId}:${actor.orgId}`, url: E2E_ORIGIN },
]);

test.beforeAll(() => {
  loadLocalEnv();
  requireLocalIntakeDemo();
});
test.afterAll(closePool);

function fixture(prefix: string, projectName: string, jobReference: string): SyntheticMailboxFixture {
  return {
    source: "synthetic_fixture_v1",
    providerEnvelopeId: `mvp-${prefix}`,
    providerThreadId: `mvp-thread-${prefix}`,
    priorProviderEnvelopeId: null,
    senderAddress: "design@studio.example.invalid",
    receivedAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    email: {
      providerSourceId: "original-message", filename: "project-intake.eml",
      bytes: Buffer.from(`From: design@studio.example.invalid\r\nTo: intake\r\nSubject: ${projectName} · package sheet\r\n\r\nAttached are the provisional structural steel and metal deck details for ${projectName}. The roof crane plan is not readable in this fictional fixture.\r\n`),
    },
    packageSheet: {
      providerSourceId: "package-sheet", filename: "packages.csv",
      bytes: Buffer.from([
        "package_code,project_name,job_reference,scope,need_by_week,depends_on",
        `steel,${projectName},${jobReference},Structural steel framing,48,`,
        `metal_deck,${projectName},${jobReference},Roofing,44,steel`,
        "",
      ].join("\n")),
    },
    drawing: { providerSourceId: "drawing", filename: "steel-drawing.pdf", bytes: Buffer.from([0xff, 0x00, 0x8a]) },
  };
}

function tradeReply(input: {
  prefix: string; index: number; threadId: string; messageId: string; inquiryId: string;
  priorMessageId: string | null; sender: string; recipient: string; leadWeeks: number; receivedAt: string;
}): SyntheticTradeReply {
  return {
    source: "synthetic_trade_reply_v1",
    providerMessageId: `mvp-${input.prefix}-reply-${input.index}`,
    providerThreadId: input.threadId,
    inReplyTo: input.priorMessageId ? null : input.messageId,
    inquiryReference: input.inquiryId,
    priorProviderMessageId: input.priorMessageId,
    senderAddress: input.sender,
    recipientAddress: input.recipient,
    receivedAt: input.receivedAt,
    email: {
      providerSourceId: "trade-email", filename: "trade-reply.eml",
      bytes: Buffer.from(`From: ${input.sender}\r\nTo: ${input.recipient}\r\nSubject: Re: ${input.prefix} availability\r\n\r\nFictional trade reply. See the bounded fixture sheet.\r\n`),
    },
    attachments: [{
      providerSourceId: "trade-sheet", filename: "lead-times.csv",
      bytes: Buffer.from([
        "package_code,lead_weeks,lead_time_basis,certainty,exclusions",
        `steel,${input.leadWeeks},After approved submittals,estimate,Installation excluded`,
        "metal_deck,6,After verified field dimensions,estimate,",
        "",
      ].join("\n")),
    }],
    sheetSourceId: "trade-sheet",
  };
}

/** Splits the register CSV (CRLF records, RFC 4180 quoting) into header and rows. */
function parseCsv(text: string) {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") { record.push(cell); cell = ""; }
    else if (char === "\r" && text[index + 1] === "\n") { record.push(cell); records.push(record); record = []; cell = ""; index += 1; }
    else cell += char;
  }
  const [header = [], ...rows] = records;
  return { header, rows, cell: (row: string[], column: string) => row[header.indexOf(column)] };
}

async function seedInbox(prefix: string, projectName: string, jobReference: string) {
  const mailboxId = randomUUID();
  const address = `intake-${prefix}@summit.example.invalid`;
  await withTx(async (tx) => {
    await tx.query("insert into orgs (id, name) values ($1, $2) on conflict (id) do nothing", [actor.orgId, actor.orgName]);
    await tx.query(
      `insert into users (id, email, display_name, is_synthetic) values ($1, 'morgan@breakwater.example.invalid', $2, true)
       on conflict (id) do nothing`, [actor.userId, actor.displayName],
    );
    await tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing",
      [actor.orgId, actor.userId]);
    await tx.query(
      `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
       values ($1, $2, 'synthetic', $3, 'MVP path inbox', true, $4)`,
      [mailboxId, actor.orgId, address, actor.userId],
    );
  });
  const { review } = await ingestSyntheticFixture(getObjectStore(), actor, mailboxId, fixture(prefix, projectName, jobReference));
  return { mailboxId, review };
}

for (const width of [1280, 390]) {
  test(`carries one project email through intake, inquiry, reply, forecast, register CSV and clock at ${width}px`, async ({ browser }) => {
    const prefix = `mvp-${randomUUID().slice(0, 8)}`;
    const projectName = `Summit Office Development ${prefix}`;
    const jobReference = `SUM-${prefix.slice(4)}`;
    const seeded = await seedInbox(prefix, projectName, jobReference);
    const intakePath = `/gc-intake/${seeded.review.id}`;

    const context = await browser.newContext({
      viewport: { width, height: 900 }, reducedMotion: "reduce", hasTouch: width === 390, isMobile: width === 390,
    });
    await identify(context);
    const page = await context.newPage();

    // 1. The fictional project email arrives in the inbox and reaches an intake receipt.
    await page.goto("/gc-intake");
    await page.locator(`a[href="${intakePath}"]`).first().click();
    await expect(page.getByRole("heading", { level: 1, name: new RegExp(projectName) })).toBeVisible();
    await expect(page.getByRole("link", { name: "packages.csv" })).toBeVisible();
    await expect(page.getByText("No candidate project was found.")).toBeVisible();

    // 2. The operator creates the project from the receipt; the decision is final.
    await page.getByRole("button", { name: "Create new", exact: true }).click();
    const create = page.getByRole("dialog");
    await expect(create.getByLabel("Project name")).toHaveValue(projectName);
    await create.getByLabel("Job reference").fill(jobReference);
    await create.getByRole("button", { name: "Create new project" }).click();
    await expect(page.getByRole("heading", { name: "Project created" })).toBeFocused();
    await expect(page.getByRole("button", { name: "Create new", exact: true })).toHaveCount(0);
    const projectId = (await getIntakeReview(actor, seeded.review.id)).decision!.projectId!;
    expect((await getIntakeReview(actor, seeded.review.id)).decision).toMatchObject({ kind: "create" });

    // 3. The project register carries the sheet's own packages; only a verified code is shown.
    await withTx(async (tx) => {
      await tx.query(
        `insert into gc_package_register (org_id, project_id, label, package_code, code_verified, source_label, created_by)
         values ($1, $2, 'Structural steel', 'steel', true, $3, $4),
                ($1, $2, 'Roofing', 'metal_deck', false, $3, $4),
                ($1, $2, 'Cooling', null, false, $3, $4)`,
        [actor.orgId, projectId, "Package sheet (synthetic fixture)", actor.userId],
      );
    });

    // 4. The exact trade inquiry is reviewed and approved in the browser, then the simulator accepts it once.
    await page.getByRole("link", { name: "Review trade inquiry" }).click();
    await expect(page).toHaveURL(`${intakePath}/inquiry`);
    await page.getByRole("button", { name: "Review inquiry" }).click();
    const approval = page.getByRole("dialog");
    await expect(approval.getByRole("heading", { name: "Review exact inquiry" })).toBeFocused();
    expect((await getInquiryReview(actor, seeded.review.id)).status).toBe("draft");
    await approval.getByRole("checkbox").check();
    await approval.getByRole("button", { name: "Approve and queue send" }).click();
    await expect(page.getByRole("heading", { name: "Queued for dispatch" })).toBeFocused();
    expect(await dispatchNextInquiry(actor)).toMatchObject({ status: "provider_accepted" });
    await page.getByRole("link", { name: "Refresh status" }).click();
    await expect(page.getByRole("heading", { name: "Accepted — no email delivered" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Retry|Resend|Approve/ })).toHaveCount(0);

    // 5. The matched reply reaches the provisional register with its cited facts.
    const inquiry = await getInquiryReview(actor, seeded.review.id);
    const receipt = inquiry.receipt!;
    const envelope = inquiry.envelope!;
    const inquiryId = receipt.inquiryId;
    const reply = (index: number, leadWeeks: number, priorMessageId: string | null) => tradeReply({
      prefix, index, threadId: receipt.threadId, messageId: receipt.messageId, inquiryId,
      priorMessageId, sender: envelope.recipient.email, recipient: envelope.sender.address, leadWeeks,
      receivedAt: new Date(Date.now() + index * 60_000).toISOString(),
    });
    await ingestSyntheticTradeReply(getObjectStore(), actor, seeded.mailboxId, reply(1, 34, null));
    const initialRegister = await getInquiryRegister(actor, seeded.review.id);
    expect(initialRegister?.current).toBeTruthy();
    await page.goto(`${intakePath}/inquiry`);
    await page.getByRole("link", { name: "Review matched reply" }).click();
    await expect(page.getByText("Reply matched", { exact: true })).toBeVisible();
    await expect(page.getByText("34 weeks", { exact: true })).toBeVisible();
    await expect(page.getByText("Installation excluded", { exact: true })).toBeVisible();
    await expect(page.getByText(/A reply does not close the inquiry/)).toBeVisible();

    // 6. The deterministic forecast, exact decision and follow-up use the same stored records.
    const steelBaseline = await createForecastBaseline(actor, projectId, {
      inquiryId, packageCode: "steel", baseline: summitSteelBaseline,
      reason: "Synthetic planning basis: 16-week design phase plus a 34-week assumed lead.",
    });
    await createForecastBaseline(actor, projectId, {
      inquiryId, packageCode: "metal_deck", baseline: summitDeckBaseline,
      reason: "Synthetic planning basis with an unresolved roof dependency.",
    });
    const firstRevision = await appendForecastRevision(actor, projectId, steelBaseline.id, {
      replyId: initialRegister!.current.id, snapshotSha256: canonicalHash(initialRegister!.current.register_snapshot),
      priorRevisionId: null, reason: "Accept the fictional 34-week steel estimate.",
    });
    const approvedSha = (await getInquiryReview(actor, seeded.review.id)).sha256!;
    const participant = await authorizeSyntheticFollowupParticipant(actor, projectId, inquiryId, approvedSha);
    const draft = await createDecisionDraft(actor, projectId, steelBaseline.id, {
      forecastRevisionId: firstRevision.id, priorDraftId: null, participantId: participant.id, ownerId: actor.userId,
      selection: "Ask the same fictional supplier for a revised steel lead time",
      objective: "Obtain a cited release-to-delivery lead once submittals are approved",
      subject: `${projectName} · revised steel lead time`,
      body: "The recorded estimate places steel at project week 50, two weeks past the week-48 need-by. Please confirm a revised lead time and the basis it depends on.",
    });
    await approveDecisionDraft(actor, projectId, steelBaseline.id, draft.id, draft.sha256);
    const attempt = await queueFollowupAttempt(actor, projectId, steelBaseline.id, draft.id);
    expect(await dispatchFollowupAttempt(actor, projectId, attempt.id)).toMatchObject({ status: "provider_accepted" });

    await ingestSyntheticTradeReply(getObjectStore(), actor, seeded.mailboxId, reply(2, 40, initialRegister!.current.provider_message_id));
    const revisedRegister = await getInquiryRegister(actor, seeded.review.id);
    expect(revisedRegister?.current.id).not.toBe(initialRegister!.current.id);
    await appendForecastRevision(actor, projectId, steelBaseline.id, {
      replyId: revisedRegister!.current.id, snapshotSha256: canonicalHash(revisedRegister!.current.register_snapshot),
      priorRevisionId: firstRevision.id, reason: "Accept the revised fictional 40-week steel estimate.",
    });
    await closeFollowup(actor, projectId, attempt.id, {
      resolution: "resolved", reason: "The matched reply cited a revised lead and its accepted revision is recorded.",
    });

    // 7. The workspace renders the same register: week 56, eight weeks past the need, a clock on the follow-up.
    await page.goto(`/projects/${projectId}/gc`);
    await expect(page.getByRole("heading", { name: "GC procurement workspace" })).toBeVisible();
    await expect(page.getByText(new RegExp(`${projectName} · Job `))).toBeVisible();
    await expect(page.getByRole("heading", { name: "Register" })).toBeVisible();
    await expect(page.getByText("8 weeks past need").filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText(/Follow-up: reply received/).filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText("Unknown", { exact: true }).filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText("Not yet interpreted").filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Structural steel · Decision detail" })).toBeVisible();
    await expect(page.getByText(/Objective resolved/).filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Export CSV" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

    // 8. The CSV export states exactly what the screen showed.
    const csvResponse = await context.request.get(`/projects/${projectId}/gc/register`);
    expect(csvResponse.status()).toBe(200);
    expect(csvResponse.headers()["content-type"]).toContain("text/csv");
    const csv = parseCsv(await csvResponse.text());
    const steel = csv.rows.find((row) => csv.cell(row, "package_name") === "Structural steel");
    expect(steel).toBeTruthy();
    expect(csv.cell(steel!, "package_code")).toBe("steel");
    expect(csv.cell(steel!, "code_verified")).toBe("true");
    expect(csv.cell(steel!, "need_by_week")).toBe("48");
    expect(csv.cell(steel!, "prior_forecast_week")).toBe("50");
    expect(csv.cell(steel!, "current_forecast_week")).toBe("56");
    expect(csv.cell(steel!, "variance_to_need_weeks")).toBe("8");
    expect(csv.cell(steel!, "variance")).toBe("8 weeks past need");
    expect(csv.cell(steel!, "transport")).toBe("simulated");
    expect(csv.cell(steel!, "closure")).toBe("resolved");
    expect(csv.cell(steel!, "reply_clock")).toMatch(/Follow-up: reply received/);
    expect(csv.cell(steel!, "return_by")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number(csv.cell(steel!, "days_before_return_by"))).toBeGreaterThanOrEqual(0);
    const cooling = csv.rows.find((row) => csv.cell(row, "package_name") === "Cooling");
    expect(csv.cell(cooling!, "package_code")).toBe("");
    expect(csv.cell(cooling!, "variance")).toBe("Not interpreted");

    // 9. The live pilot stays closed: no entry point and the route refuses without the gates.
    await expect(page.getByRole("link", { name: "Live pilot" })).toHaveCount(0);
    const live = await context.request.get(`/projects/${projectId}/gc/live`, { maxRedirects: 0 });
    expect(live.status()).toBe(307);
    expect(live.headers()["location"]).toBe("/not-found");
    // The screen that drafts trade inquiries sits behind the same gate, so it is not reachable here either.
    const prepare = await context.request.get(`/projects/${projectId}/gc/live/inquiries`, { maxRedirects: 0 });
    expect(prepare.status()).toBe(307);
    expect(prepare.headers()["location"]).toBe("/not-found");
    await page.goto(`/projects/${projectId}/gc/live`);
    await expect(page.getByRole("heading", { name: "Not found", exact: true })).toBeVisible();
    await expect(page.getByText(/does not exist, or you do not have access/)).toBeVisible();

    await context.close();
  });
}
