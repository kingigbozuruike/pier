import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { approveDraftFromWorkspace } from "../../src/server/gc-intake/live-workspace-actions";
import { liveActionPolicy, livePagePolicy } from "../../src/server/gc-intake/live-local";
import { deriveProcurementForecast, type ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { exportWorkspaceRegisterCsv } from "../../src/server/gc-intake/workspace-export";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { anthropicPricing } from "../../src/server/gc-intake/model-interpretation";
import { avery, ORG_A } from "./helpers";

const bindingOf = (bindingId: string) => ({ bindingId, orgId: ORG_A, email: `pilot-${bindingId}@example.invalid` });
const assumed = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fictional plan" });
const source = { artifactId: "gmail:register", providerSourceId: "lead_weeks", location: "Lead weeks: line 1" };
const evidence = (lead: number): ReplyPackageFacts => ({
  code: "steel", leadWeeks: { state: "found", value: lead, source },
  basis: { state: "found", value: "After approved submittals", source },
  certainty: { state: "found", value: "estimate", source },
  exclusions: { state: "missing", source },
});
const baseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(16), requiredWeek: assumed(48), originalLeadWeeks: assumed(34),
  dependency: { kind: "sequential", rationale: "Assumed release after design" },
  leadTimeBasis: "After approved submittals",
};
const revision = (id: string, priorRevisionId: string | null, lead: number) => ({
  id, priorRevisionId, registerSha256: canonicalHash({ id }), replyMessageId: `<reply-${id}@example.invalid>`,
  evidence: evidence(lead),
  result: deriveProcurementForecast({ baseline, current: evidence(lead),
    previous: priorRevisionId ? evidence(lead - 6) : undefined }),
  reason: "Accept the fictional reply", acceptedBy: avery.userId, acceptedAt: new Date().toISOString(),
});

afterEach(async () => {
  // A lapsed row poisons the shared retention lease for every later suite, so clean up after ourselves.
  await getPool().query("delete from gc_gmail_test_inquiries where expires_at <= clock_timestamp()");
  await getPool().query("delete from gc_gmail_retention_health");
});

it("maps the pilot store into the workspace, approves exact drafts, and marks expired rows", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Summit Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);

  const inquiryId = randomUUID();
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-104: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-1@pier.local>", projectId, source: { messageId: "msg-1", proposalSha256: "a".repeat(64) } };
  const envelopeSha = canonicalHash(envelope);
  const first = revision(randomUUID(), null, 34);
  const tip = revision(randomUUID(), first.id, 40);
  const expiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,created_at,expires_at,
        forecast_baseline,forecast_baseline_sha256,forecast_revisions)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'draft',clock_timestamp(),$9,$10,$11,$12)`,
    [inquiryId, ORG_A, binding.bindingId, projectId, "b".repeat(64), { messageId: "msg-1", proposal: { facts: [] } },
      envelope, envelopeSha, expiry,
      { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
        createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) },
      "d".repeat(64), JSON.stringify([first, tip])]);
  const followupEnvelope = { purpose: "pier_gmail_test_followup", from: binding.email, to: "trade@example.invalid",
    subject: "Re: Pier test inquiry SUM-104: lead times", bodyText: "Please confirm a revised lead time.",
    rfcMessageId: "<pier-test-followup@pier.local>", inReplyTo: envelope.rfcMessageId, references: envelope.rfcMessageId,
    projectId, source: { inquiryId, threadId: "thread-1", forecastRevisionId: tip.id, registerSha256: tip.registerSha256,
      ownerId: avery.userId }, objective: "Get a cited lead", selection: "Ask for a revised lead" };
  const followupId = randomUUID();
  await db.query(
    `insert into gc_gmail_test_followups
       (id,org_id,binding_id,inquiry_id,forecast_revision_id,envelope,envelope_sha256,status,created_by)
     values ($1,$2,$3,$4,$5,$6,$7,'draft',$8)`,
    [followupId, ORG_A, binding.bindingId, inquiryId, tip.id, followupEnvelope, canonicalHash(followupEnvelope), avery.userId]);

  await closePool();
  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  expect(workspace).toMatchObject({ transport: "live", label: expect.stringContaining("Live Gmail test pilot") });
  expect(workspace.expiresAt!.getTime()).toBe(expiry.getTime());
  expect(workspace.packages.map((pkg) => pkg.status)).toEqual(["exposed"]);

  const pkg = workspace.packages[0]!;
  expect(pkg).toMatchObject({ code: "steel", codeVerified: true, status: "exposed", needByWeek: 48 });

  // The live register CSV is the same read model the screen renders, column for column.
  const csv = exportWorkspaceRegisterCsv(workspace).trimEnd().split("\r\n");
  const headings = csv[0]!.split(",");
  const cells = Object.fromEntries(csv[1]!.split(",").map((cell, index) => [headings[index], cell]));
  expect(headings).toContain("package_code");
  expect(cells).toMatchObject({ package_id: inquiryId, package_code: "steel", code_verified: "true",
    source_label: "Live Gmail pilot register", status: "Exposed", baseline_lead_weeks: "34",
    assumed_baseline_week: "50", need_by_week: "48", current_forecast_week: "56", variance_to_need_weeks: "8",
    variance: "8 weeks past need", transport: "live", followup_status: pkg.followup!.state,
    forecast_revision_id: pkg.current!.id, rule_version: "package-week-v1", scope: "package_dependency_only" });
  expect(pkg.current!.result.forecast!.week).toBe(56);
  expect(pkg.revisions).toHaveLength(2);
  expect(pkg.inquiry).toMatchObject({ id: inquiryId, status: "draft", sha256: envelopeSha, approvedAt: null, sent: null });
  expect(pkg.decision).toMatchObject({ id: followupId, status: "draft", payloadSha256: canonicalHash(followupEnvelope) });
  expect(pkg.followup).toMatchObject({ state: "not_sent", transport: "live", attemptId: followupId });
  expect(pkg.audit.map((entry) => entry.eventType)).toEqual(expect.arrayContaining(["gc_inquiry.drafted", "gc_decision.drafted"]));

  const ctx = { db: getPool(), pilot: {} as never, operator: { userId: avery.userId, sessionId: "workspace" },
    binding, actor: avery, policy: { projects: [] }, ready: async () => undefined } as unknown as LiveContext;
  await approveDraftFromWorkspace(ctx, projectId, "inquiry", inquiryId, envelopeSha);
  await approveDraftFromWorkspace(ctx, projectId, "followup", followupId, canonicalHash(followupEnvelope));
  await expect(approveDraftFromWorkspace(ctx, projectId, "followup", followupId, canonicalHash(followupEnvelope)))
    .rejects.toThrow(/not approvable/);
  await expect(approveDraftFromWorkspace(ctx, randomUUID(), "inquiry", inquiryId, envelopeSha))
    .rejects.toThrow(/does not belong to this project/);

  const expiredId = randomUUID();
  const expiredEnvelope = { ...envelope, rfcMessageId: "<pier-test-expired@pier.local>", source: { messageId: "msg-2", proposalSha256: "e".repeat(64) } };
  await getPool().query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,created_at,expires_at,
        forecast_baseline,forecast_baseline_sha256,forecast_revisions)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'draft',clock_timestamp() - interval '3 hours',clock_timestamp() - interval '1 hour',
        $9,$10,$11)`,
    [expiredId, ORG_A, binding.bindingId, projectId, "f".repeat(64), { messageId: "msg-2", proposal: { facts: [] } },
      expiredEnvelope, canonicalHash(expiredEnvelope),
      { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
        createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) },
      "d".repeat(64), JSON.stringify([first, tip])]);
  await expect(approveDraftFromWorkspace(ctx, projectId, "inquiry", expiredId, canonicalHash(expiredEnvelope)))
    .rejects.toThrow(/not healthy/);

  const approved = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  expect(approved.packages.map((pkg) => pkg.status)).toEqual(["exposed", "expired"]);
  const expired = approved.packages[1]!;
  expect(expired).toMatchObject({ status: "expired", nextAction: "Source evidence expired",
    baseline: null, current: null, prior: null, decision: null, followup: null, needByWeek: null });
  expect(expired.revisions).toEqual([]);
  expect(expired.inquiry).toMatchObject({ id: expiredId, status: "draft", expired: true, envelope: null,
    sent: null, registerReviewed: false });
  const approvedPackage = approved.packages.find((item) => item.id === inquiryId)!;
  expect(approvedPackage.inquiry).toMatchObject({ status: "approved", approvedByName: "Avery Chen" });
  expect(approvedPackage.followup?.status).toBe("approved");
  expect(approvedPackage.decision?.status).toBe("approved");
  expect(approvedPackage.nextAction).toBe("Dispatch the approved follow-up");

  await getPool().query("delete from gc_gmail_retention_health");
  const withheld = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  expect(withheld.label).toContain("mail retention is not running");
  for (const item of withheld.packages) {
    expect(item).toMatchObject({ baseline: null, current: null, decision: null, followup: null });
    expect(item.revisions).toEqual([]);
    expect(item.inquiry?.envelope).toBeNull();
  }
  expect(JSON.stringify(withheld)).not.toContain("Fictional test inquiry only");
});

it("keeps approval, send and reply interpretation behind the local live gates", async () => {
  expect(liveActionPolicy({})).toMatchObject({ approve: false, send: false, interpret: false });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1" }))
    .toMatchObject({ approve: true, send: false, interpret: false });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_READ_ENABLE: "1",
    PIER_GMAIL_SEND_ENABLE: "1", PIER_GMAIL_POLICY_FILE: "/tmp/pilot-policy.json" }))
    .toMatchObject({ approve: true, send: true, interpret: false });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_MODEL_ENABLE: "1",
    ANTHROPIC_API_KEY: "test-key", PIER_ANTHROPIC_PRICING_CONFIRMED: anthropicPricing }))
    .toMatchObject({ interpret: true, read: false });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_READ_ENABLE: "1" }))
    .toMatchObject({ read: true, interpret: false });
  const gates = { PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_READ_ENABLE: "1",
    PIER_GMAIL_SEND_ENABLE: "1" };
  // The page never offers a send the protected directory cannot back: an unset file is a gate,
  // an unreadable one is a stated read failure rather than a send the action would then refuse.
  await expect(livePagePolicy(gates)).resolves.toMatchObject({ send: false });
  await expect(livePagePolicy({ ...gates, PIER_GMAIL_POLICY_FILE: "/nonexistent/pier-policy.json" }))
    .resolves.toMatchObject({ send: false, reason: "The protected trade directory could not be read, so no test recipient is approved." });
});

it("shows a reply clock only for an inquiry the pilot actually delivered", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Clock Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);
  const expiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const insert = async (status: "draft" | "approved" | "provider_accepted", sent: boolean) => {
    const id = randomUUID();
    const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
      subject: `Pier test inquiry SUM-104: ${status}`, bodyText: "Fictional test inquiry only.",
      returnBy: "2020-01-10", rfcMessageId: `<pier-test-${id}@pier.local>`, projectId,
      source: { messageId: `msg-${id}`, proposalSha256: "a".repeat(64) } };
    await db.query(
      `insert into gc_gmail_test_inquiries
         (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,created_at,expires_at,
          forecast_baseline,forecast_baseline_sha256,forecast_revisions,provider_message_id,provider_thread_id,approved_by,approved_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, ORG_A, binding.bindingId, projectId, canonicalHash(id), { messageId: `msg-${id}`, proposal: { facts: [] } },
        envelope, canonicalHash(envelope), status, expiry,
        { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
          createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) },
        "d".repeat(64), JSON.stringify(sent ? [] : [revision(randomUUID(), null, 34)]),
        sent ? `message-${id}` : null, sent ? "thread-1" : null,
        status === "draft" ? null : avery.userId, status === "draft" ? null : new Date()]);
    return id;
  };
  const draftId = await insert("draft", false);
  const approvedId = await insert("approved", false);
  const sentId = await insert("provider_accepted", true);

  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  const byId = new Map(workspace.packages.map((pkg) => [pkg.id, pkg]));
  for (const id of [draftId, approvedId]) {
    const pkg = byId.get(id)!;
    expect(pkg.clock).toEqual({ returnBy: null, state: "nothing_sent", daysBeforeReturnBy: null, replyReceivedAt: null,
      request: "inquiry", text: "No return-by date: nothing sent" });
    expect(pkg.nextAction).not.toMatch(/Overdue|Awaiting/);
  }
  const sent = byId.get(sentId)!;
  expect(sent.clock).toMatchObject({ returnBy: "2020-01-10", state: "overdue", request: "inquiry", replyReceivedAt: null });
  expect(sent.clock.daysBeforeReturnBy).toBeLessThan(0);
  expect(sent.clock.text).toMatch(/^Initial inquiry: overdue by \d+ days$/);

  const csv = exportWorkspaceRegisterCsv(workspace).trimEnd().split("\r\n");
  const header = csv[0]!.split(",");
  const rowFor = (id: string) => csv.find((row) => row.startsWith(id))!.split(",");
  const draftRow = rowFor(draftId);
  expect(draftRow[header.indexOf("return_by")]).toBe("");
  expect(draftRow[header.indexOf("reply_clock")]).toBe("No return-by date: nothing sent");
  expect(draftRow[header.indexOf("reply_received_at")]).toBe("");
  const sentRow = rowFor(sentId);
  expect(sentRow[header.indexOf("days_before_return_by")]).toBe(String(sent.clock.daysBeforeReturnBy));
  expect(sentRow[header.indexOf("days_before_return_by")]).not.toContain("'");
  expect(sentRow[header.indexOf("reply_received_at")]).toBe("");
});

it("reads a pilot row whose stored baseline is incomplete instead of taking the page down", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Bare Baseline Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);

  const inquiryId = randomUUID();
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-105: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-bare-baseline@pier.local>", projectId, source: { messageId: "msg-bare", proposalSha256: "a".repeat(64) } };
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,created_at,expires_at,
        forecast_baseline,forecast_baseline_sha256,forecast_revisions)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'draft',clock_timestamp(),$9,$10,$11,$12)`,
    [inquiryId, ORG_A, binding.bindingId, projectId, canonicalHash("bare-baseline"), { messageId: "msg-bare", proposal: { facts: [] } },
      envelope, canonicalHash(envelope), new Date(Date.now() + 6 * 60 * 60 * 1000),
      { packageCode: "steel", ...baseline }, "d".repeat(64), JSON.stringify([revision(randomUUID(), null, 34)])]);

  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  expect(workspace.packages).toHaveLength(1);
  const pkg = workspace.packages[0]!;
  expect(pkg).toMatchObject({ name: "Trade package (not yet interpreted)", code: null, codeVerified: false,
    baseline: null, needByWeek: null, steps: null });
  expect(pkg.status).not.toBe("expired");
  expect(pkg.nextAction).not.toMatch(/week/);
});

it("keeps the reply steps for a sent inquiry that has no baseline yet", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live No Baseline Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);

  const inquiryId = randomUUID();
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-106: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-no-baseline@pier.local>", projectId, source: { messageId: "msg-none", proposalSha256: "a".repeat(64) } };
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,created_at,expires_at,
        forecast_baseline,forecast_revisions,provider_message_id,provider_thread_id,approved_by,approved_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'provider_accepted',clock_timestamp(),$9,null,'[]'::jsonb,$10,'thread-1',$11,clock_timestamp())`,
    [inquiryId, ORG_A, binding.bindingId, projectId, canonicalHash("no-baseline"), { messageId: "msg-none", proposal: { facts: [] } },
      envelope, canonicalHash(envelope), new Date(Date.now() + 6 * 60 * 60 * 1000), `message-${inquiryId}`, avery.userId]);

  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  const pkg = workspace.packages[0]!;
  expect(pkg.baseline).toBeNull();
  expect(pkg.steps?.recordInquiryReply).toEqual({ refId: inquiryId });
  expect(pkg.steps?.draftFollowup).toBeNull();
});

it("compares one package's two approved directory contacts, never their shared pilot domain", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Comparison Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`,
    [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);
  const expiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const priceFacts = (amount: string, lead: number) => [
    { field: "unit_price", state: "provisional", evidence: [{ value: amount, quote: `Price: ${amount} USD per tonne`,
      source: { artifactId: "gmail:reply", providerSourceId: "unit_price", location: "Body line 7" } }], reviewedBy: avery.userId },
    { field: "price_currency", state: "provisional", evidence: [{ value: "USD", quote: `Price: ${amount} USD per tonne`,
      source: { artifactId: "gmail:reply", providerSourceId: "price_currency", location: "Body line 7" } }], reviewedBy: avery.userId },
    { field: "price_basis", state: "provisional", evidence: [{ value: "per tonne", quote: `Price: ${amount} USD per tonne`,
      source: { artifactId: "gmail:reply", providerSourceId: "price_basis", location: "Body line 7" } }], reviewedBy: avery.userId },
    { field: "lead_weeks", state: "provisional", evidence: [{ value: lead, quote: `Lead weeks: ${lead}`,
      source: { artifactId: "gmail:reply", providerSourceId: "lead_weeks", location: "Body line 1" } }], reviewedBy: avery.userId },
  ];
  // One pilot inbox, two approved contacts: a plus-addressed pair of the same domain.
  const insert = async (contact: { id: string; company: string; address: string }, amount: string, messageN: number) => {
    const id = randomUUID();
    const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: contact.address,
      subject: "Pier test inquiry SUM-104 steel: lead time and indicative price", bodyText: "Fictional test inquiry only.",
      returnBy: "2020-01-10", rfcMessageId: `<pier-test-${id}@pier.local>`, projectId,
      package: { code: "steel", scope: "Structural steel framing", needByWeek: 48 },
      counterparty: { id: contact.id, trade: "structural steel", company: contact.company, address: contact.address },
      source: { messageId: `msg-${messageN}`, proposalSha256: "a".repeat(64) } };
    const register = { messageId: `reply-${contact.id}-${messageN}`, threadId: `t-${contact.id}`, correlatedTo: envelope.rfcMessageId,
      attestation: { counterpartSentMessageId: `<r-${contact.id}@pier.local>`, bodySha256: "b".repeat(64), attestedBy: avery.userId },
      proposal: { facts: priceFacts(amount, 34) } };
    await getPool().query(
      `insert into gc_gmail_test_inquiries
         (id,org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,status,
          created_at,expires_at,forecast_baseline,forecast_baseline_sha256,forecast_revisions,provider_message_id,provider_thread_id,
          rfc_message_id,reply_message_key,register,register_sha256,register_reviewed_by,register_reviewed_at,
          approved_by,approved_at)
       values ($1,$2,$3,$4,$5,'steel',$6,$7,$8,$9,'provider_accepted',clock_timestamp(),$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
         $20,clock_timestamp(),$21,clock_timestamp())`,
      [id, ORG_A, binding.bindingId, projectId, canonicalHash(`msg-${messageN}-${contact.id}`), contact.id,
        { messageId: `msg-${messageN}`, proposal: { facts: [] } }, envelope, canonicalHash(envelope), expiry,
        { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
          createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) }, "d".repeat(64), "[]",
        `message-${id}`, `t-${contact.id}`, envelope.rfcMessageId, canonicalHash(register.messageId), register,
        canonicalHash(register), avery.userId, avery.userId]);
    return id;
  };
  const mill = { id: "steelworks-mills", company: "Steelworks Mills", address: `pilot+steel@${new URL(`mailto:${binding.email}`).pathname.split("@")[1]}` };
  const fabrication = { id: "harbor-fabrication", company: "Harbor Fabrication",
    address: `pilot+fabrication@${new URL(`mailto:${binding.email}`).pathname.split("@")[1]}` };
  const millId = await insert(mill, "1240.50", 1);
  const fabricationId = await insert(fabrication, "1180.00", 1);

  await closePool();
  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  const pkg = workspace.packages.find((item) => item.id === millId)!;
  expect(pkg.comparison).toMatchObject({ state: "comparable", currency: "USD", basis: "per tonne", spread: "60.50" });
  if (pkg.comparison?.state !== "comparable") throw new Error("expected a comparable set");
  expect(pkg.comparison.offers.map((offer) => offer.inquiryId)).toEqual([fabricationId, millId]);
  expect(pkg.comparison.offers.map((offer) => offer.counterparty.id)).toEqual(["harbor-fabrication", "steelworks-mills"]);
  expect(pkg.comparison.lowest.counterparty.address).toBe(fabrication.address);
  expect(new URL(`mailto:${mill.address}`).pathname.split("@")[1])
    .toBe(new URL(`mailto:${fabrication.address}`).pathname.split("@")[1]);

  // A second statement from a counterparty that already priced the package is not a second counterparty.
  await insert(mill, "1300.00", 2);
  const repeated = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  expect(repeated.packages.find((item) => item.id === millId)!.comparison).toMatchObject({ state: "incomparable" });
  const repeatedComparison = repeated.packages.find((item) => item.id === millId)!.comparison;
  expect(repeatedComparison?.state === "incomparable" ? repeatedComparison.reason : "").toMatch(/more than once/);
});

it("asks a second follow-up once the first is sent, and never holds two open drafts", async () => {
  const db = getPool();
  const binding = bindingOf(randomUUID());
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Follow-up Pilot',$3)", [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, binding.bindingId, avery.userId, binding.email, "x".repeat(64)]);
  await db.query("insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())", [randomUUID()]);
  const expiry = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const inquiryId = randomUUID();
  const rfc = "<pier-test-second@pier.local>";
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-104 steel: lead time and indicative price", bodyText: "Fictional test inquiry only.",
    returnBy: "2020-01-10", rfcMessageId: rfc, projectId, package: { code: "steel", scope: "Structural steel framing", needByWeek: 48 },
    counterparty: { id: "steel-a", trade: "Structural steel", company: "Kestrel Iron Works LLC", address: "trade@example.invalid" },
    source: { messageId: "msg-second", proposalSha256: "a".repeat(64) } };
  const tip = revision(randomUUID(), null, 34);
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,status,
        created_at,expires_at,forecast_baseline,forecast_baseline_sha256,forecast_revisions,provider_message_id,provider_thread_id,
        rfc_message_id,approved_by,approved_at)
     values ($1,$2,$3,$4,$5,'steel','steel-a',$6,$7,$8,'provider_accepted',clock_timestamp(),$9,$10,$11,$12,$13,$14,$15,$16,clock_timestamp())`,
    [inquiryId, ORG_A, binding.bindingId, projectId, "b".repeat(64), { messageId: "msg-second", proposal: { facts: [] } },
      envelope, canonicalHash(envelope), expiry,
      { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
        createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) }, "d".repeat(64), JSON.stringify([tip]),
      "message-second", "t-second", rfc, avery.userId]);
  const followup = (status: "draft" | "provider_accepted", createdAt: string, objective: string) => {
    const row = { purpose: "pier_gmail_test_followup", from: binding.email, to: "trade@example.invalid",
      subject: "Re: Pier test inquiry SUM-104 steel: lead time and indicative price", bodyText: objective,
      rfcMessageId: `<${objective.replace(/\s+/g, "-")}@pier.local>`, inReplyTo: rfc, references: rfc, projectId,
      source: { inquiryId, threadId: "t-second", forecastRevisionId: tip.id, registerSha256: tip.registerSha256,
        ownerId: avery.userId }, objective, selection: "Ask for a narrower answer", returnBy: "2020-01-10" };
    return { id: randomUUID(), envelope: row, sha256: canonicalHash(row), status, createdAt };
  };
  const insert = (row: ReturnType<typeof followup>) => db.query(
    `insert into gc_gmail_test_followups
       (id,org_id,binding_id,inquiry_id,forecast_revision_id,envelope,envelope_sha256,status,created_by,created_at,
        approved_by,approved_at,provider_message_id,provider_thread_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [row.id, ORG_A, binding.bindingId, inquiryId, tip.id, row.envelope, row.sha256, row.status, avery.userId, row.createdAt,
      row.status === "draft" ? null : avery.userId, row.status === "draft" ? null : new Date(row.createdAt),
      row.status === "draft" ? null : `followup-${row.id}`, row.status === "draft" ? null : "t-second"]);
  const first = followup("provider_accepted", new Date(Date.now() - 60_000).toISOString(), "First question");
  await insert(first);
  const second = followup("draft", new Date().toISOString(), "Second question");
  await expect(insert(second)).resolves.toBeTruthy();
  // The open-draft slot is one per inquiry: a third draft before the second is sent is refused.
  await expect(insert(followup("draft", new Date().toISOString(), "Third question")))
    .rejects.toThrow(/gc_gmail_test_followups_open_per_inquiry/);

  // An uncertain send keeps the slot shut: nothing may be drafted behind a message whose delivery is unknown.
  await db.query("delete from gc_gmail_test_followups where inquiry_id = $1", [inquiryId]);
  const uncertain = followup("provider_accepted", new Date().toISOString(), "Uncertain question");
  await db.query(
    `insert into gc_gmail_test_followups
       (id,org_id,binding_id,inquiry_id,forecast_revision_id,envelope,envelope_sha256,status,created_by,created_at,
        approved_by,approved_at)
     values ($1,$2,$3,$4,$5,$6,$7,'uncertain',$8,$9,$8,$9)`,
    [uncertain.id, ORG_A, binding.bindingId, inquiryId, tip.id, uncertain.envelope, uncertain.sha256, avery.userId,
      uncertain.createdAt]);
  await expect(insert(followup("draft", new Date().toISOString(), "Question after an uncertain send")))
    .rejects.toThrow(/gc_gmail_test_followups_open_per_inquiry/);
  await db.query("delete from gc_gmail_test_followups where inquiry_id = $1", [inquiryId]);
  await insert(first);
  await insert(second);

  const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
  const pkg = workspace.packages.find((item) => item.id === inquiryId)!;
  expect(pkg.followup).toMatchObject({ attemptId: second.id, state: "not_sent" });
  const drafted = workspace.audit.filter((entry) => entry.eventType === "gc_decision.drafted").map((entry) => entry.entityId);
  expect(drafted).toEqual(expect.arrayContaining([first.id, second.id]));
});
