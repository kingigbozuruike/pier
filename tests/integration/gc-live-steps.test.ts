import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { acceptRevisionFromWorkspace, closeFollowupFromWorkspace, createBaselineFromWorkspace,
  draftFollowupFromWorkspace } from "../../src/server/gc-intake/live-workspace-steps";
import { deriveProcurementForecast, type ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { avery, ORG_A } from "./helpers";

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
const revision = (id: string, priorRevisionId: string | null, lead: number, registerSha256: string) => ({
  id, priorRevisionId, registerSha256, replyMessageId: `<reply-${id}@example.invalid>`, evidence: evidence(lead),
  result: deriveProcurementForecast({ baseline, current: evidence(lead), previous: priorRevisionId ? evidence(lead - 6) : undefined }),
  reason: "Accept the fictional reply", acceptedBy: avery.userId, acceptedAt: new Date().toISOString(),
});
const register = (messageId: string) => ({
  messageId, threadId: "thread-1", correlatedTo: "<pier-test-1@pier.local>",
  attestation: { counterpartSentMessageId: `<reply-${messageId}@example.invalid>`, bodySha256: "a".repeat(64), attestedBy: avery.userId },
  proposal: { facts: [
    { field: "lead_weeks", state: "provisional" as const, evidence: [{ value: 40, quote: "Lead weeks: 40",
      source: { ...source, location: "Lead weeks: line 1" } }] },
    { field: "lead_basis", state: "provisional" as const, evidence: [{ value: "After approved submittals",
      quote: "Basis: after approved submittals", source: { ...source, location: "Basis: line 2" } }] },
    { field: "certainty", state: "provisional" as const, evidence: [{ value: "estimate", quote: "Certainty: estimate",
      source: { ...source, location: "Certainty: line 3" } }] },
  ] },
});

afterEach(async () => {
  await getPool().query("delete from gc_gmail_retention_health");
});

it("drives the guarded pilot steps from the workspace with exact digests", async () => {
  const db = getPool();
  const bindingId = randomUUID();
  const binding = { orgId: ORG_A, bindingId, email: `pilot-${bindingId}@example.invalid` };
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Steps Pilot',$3)",
    [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, bindingId, avery.userId, binding.email, "x".repeat(64)]);
  const healthy = () => getPool().query(`insert into gc_gmail_retention_health(singleton,worker_id,healthy_at)
    values (true,$1,clock_timestamp()) on conflict (singleton) do update set healthy_at = clock_timestamp()`, [randomUUID()]);
  // Other suites hold lapsed pilot rows in this shared database for a moment; the retention lease
  // reads those too, so retry until the lease is clean instead of racing them.
  const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
  const withLease = async <T,>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await healthy();
      try {
        return await run();
      } catch (error) {
        if (!/retention is not healthy/.test(String(error))) throw error;
        await pause();
      }
    }
    throw new Error("The pilot retention lease never became healthy");
  };
  const load = () => withLease(async () => {
    const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
    if (workspace.label.includes("withheld")) throw new Error("Gmail retention is not healthy");
    return workspace;
  });
  await healthy();

  const inquiryId = randomUUID();
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-201: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-1@pier.local>", projectId, source: { messageId: "msg-1", proposalSha256: "a".repeat(64) } };
  const reviewed = register("msg-2");
  const reviewedSha = canonicalHash(reviewed);
  const first = revision(randomUUID(), null, 34, "c".repeat(64));
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,approved_by,approved_at,
        provider_message_id,provider_thread_id,rfc_message_id,reply_message_key,register,register_sha256,register_reviewed_by,
        register_reviewed_at,created_at,expires_at,forecast_baseline,forecast_baseline_sha256,forecast_revisions)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'provider_accepted',$9,clock_timestamp(),'18f0c0ffee1234567','18f0c0ffee7654321',
        '<pier-test-1@pier.local>',$10,$11,$12,$9,clock_timestamp(),clock_timestamp(),clock_timestamp() + interval '30 hours',$13,$14,$15)`,
    [inquiryId, ORG_A, bindingId, projectId, "b".repeat(64), { messageId: "msg-1", proposal: { facts: [] } }, envelope,
      canonicalHash(envelope), avery.userId, "d".repeat(64), reviewed, reviewedSha,
      { packageCode: "steel", baseline, reason: "Fictional baseline", createdBy: avery.userId,
        createdAt: new Date().toISOString(), sourceRegisterSha256: "c".repeat(64) },
      "e".repeat(64), JSON.stringify([first])]);

  await closePool();
  const workspace = await load();
  const pkg = workspace.packages[0]!;
  expect(pkg.steps).toMatchObject({
    draftFollowup: { forecastRevisionId: first.id },
    acceptInquiryRevision: { digest: reviewedSha, priorRevisionId: first.id, citedLeadWeeks: "40",
      citedBasis: "After approved submittals", certainty: "estimate", nextWeek: 56 },
    acceptFollowupRevision: null,
    closeFollowup: null,
  });

  const ctx = { db: getPool(), pilot: {} as never, operator: { userId: avery.userId, sessionId: "steps" },
    binding, actor: avery, policy: { projects: [] }, ready: async () => undefined } as unknown as LiveContext;

  await expect(withLease(() => draftFollowupFromWorkspace(ctx, randomUUID(), inquiryId, { forecastRevisionId: first.id,
    objective: "Confirm the lead", selection: "Revised lead", bodyText: "Please confirm." })))
    .rejects.toThrow(/does not belong to this project/);
  const draft = await withLease(() => draftFollowupFromWorkspace(ctx, projectId, inquiryId, { forecastRevisionId: first.id,
    objective: "Confirm the lead", selection: "Revised lead", bodyText: "Please confirm the revised lead time." }));
  expect(draft.id).toBeTruthy();
  const drafted = await load();
  expect(drafted.packages[0]!.steps?.draftFollowup).toBeNull();
  expect(drafted.packages[0]!.followup).toMatchObject({ state: "not_sent", status: "draft" });

  await expect(withLease(() => acceptRevisionFromWorkspace(ctx, randomUUID(), { kind: "inquiry", refId: inquiryId,
    priorRevisionId: first.id, sha256: reviewedSha, reason: "Reviewed evidence" })))
    .rejects.toThrow(/does not belong to this project/);
  await expect(withLease(() => acceptRevisionFromWorkspace(ctx, projectId, { kind: "inquiry", refId: inquiryId,
    priorRevisionId: randomUUID(), sha256: reviewedSha, reason: "Reviewed evidence" })))
    .rejects.toThrow(/stale/);
  const accepted = await withLease(() => acceptRevisionFromWorkspace(ctx, projectId, { kind: "inquiry", refId: inquiryId,
    priorRevisionId: first.id, sha256: reviewedSha, reason: "Reviewed evidence" }));
  expect(accepted.revisionId).toBeTruthy();
  await expect(withLease(() => acceptRevisionFromWorkspace(ctx, projectId, { kind: "inquiry", refId: inquiryId,
    priorRevisionId: accepted.revisionId, sha256: reviewedSha, reason: "Reviewed evidence" })))
    .rejects.toThrow(/already accepted/);

  const after = await load();
  expect(after.packages[0]!.steps?.acceptInquiryRevision).toBeNull();
  expect(after.packages[0]!.current!.result.forecast!.week).toBe(56);

  // A recorded but unreviewed reply must carry its row id, otherwise the review form posts an empty refId.
  const pendingId = randomUUID();
  const pendingRegister = register("msg-3");
  const pendingSha = canonicalHash(pendingRegister);
  await healthy();
  await getPool().query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,proposal,envelope,envelope_sha256,status,approved_by,approved_at,
        provider_message_id,provider_thread_id,rfc_message_id,reply_message_key,register,register_sha256,created_at,expires_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'provider_accepted',$9,clock_timestamp(),'18f0c0ffee1234567','18f0c0ffee7654321',
        '<pier-test-9@pier.local>',$10,$11,$12,clock_timestamp(),clock_timestamp() + interval '30 hours')`,
    [pendingId, ORG_A, bindingId, projectId, "9".repeat(64), { messageId: "msg-3", proposal: { facts: [] } }, envelope,
      canonicalHash(envelope), avery.userId, "8".repeat(64), JSON.stringify(pendingRegister), pendingSha]);
  const pending = (await load()).packages.find((item) => item.id === pendingId)!.steps!;
  expect(pending.recordInquiryReply).toBeNull();
  expect(pending.reviewInquiryReply).toEqual({ refId: pendingId, registerSha256: pendingSha });

  await expect(withLease(() => closeFollowupFromWorkspace(ctx, randomUUID(), randomUUID(), { forecastRevisionId: accepted.revisionId,
    assessmentSha256: "f".repeat(64), resolution: "unresolved", note: "Not enough evidence" })))
    .rejects.toThrow(/does not belong to this project/);
});

it("records the first forecast baseline from the reviewed reply, in the workspace", async () => {
  const db = getPool();
  const bindingId = randomUUID();
  const binding = { orgId: ORG_A, bindingId, email: `pilot-${bindingId}@example.invalid` };
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Live Baseline Pilot',$3)",
    [projectId, ORG_A, avery.userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, bindingId, avery.userId, binding.email, "x".repeat(64)]);
  const healthy = () => getPool().query(`insert into gc_gmail_retention_health(singleton,worker_id,healthy_at)
    values (true,$1,clock_timestamp()) on conflict (singleton) do update set healthy_at = clock_timestamp()`, [randomUUID()]);
  const pause = () => new Promise((resolve) => setTimeout(resolve, 200));
  const withLease = async <T,>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await healthy();
      try {
        return await run();
      } catch (error) {
        if (!/retention is not healthy/.test(String(error))) throw error;
        await pause();
      }
    }
    throw new Error("The pilot retention lease never became healthy");
  };
  const load = () => withLease(async () => {
    const workspace = await loadGcWorkspace(avery, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }));
    if (workspace.label.includes("withheld")) throw new Error("Gmail retention is not healthy");
    return workspace;
  });
  await healthy();

  const inquiryId = randomUUID();
  const envelope = { purpose: "pier_gmail_test_inquiry", from: binding.email, to: "trade@example.invalid",
    subject: "Pier test inquiry SUM-301: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-1@pier.local>", projectId,
    package: { code: "steel", scope: "Structural steel framing", needByWeek: 48 },
    source: { messageId: "msg-1", proposalSha256: "a".repeat(64) } };
  const reviewed = register("msg-4");
  const reviewedSha = canonicalHash(reviewed);
  await db.query(
    `insert into gc_gmail_test_inquiries
       (id,org_id,binding_id,project_id,source_message_key,package_code,contact_id,proposal,envelope,envelope_sha256,status,
        approved_by,approved_at,provider_message_id,provider_thread_id,rfc_message_id,reply_message_key,register,
        register_sha256,register_reviewed_by,register_reviewed_at,created_at,expires_at)
     values ($1,$2,$3,$4,$5,'steel','steel-a',$6,$7,$8,'provider_accepted',$9,clock_timestamp(),'18f0c0ffee1234567',
        '18f0c0ffee7654321','<pier-test-1@pier.local>',$10,$11,$12,$9,clock_timestamp(),clock_timestamp(),
        clock_timestamp() + interval '30 hours')`,
    [inquiryId, ORG_A, bindingId, projectId, "7".repeat(64), { messageId: "msg-1", proposal: { facts: [] } }, envelope,
      canonicalHash(envelope), avery.userId, "6".repeat(64), reviewed, reviewedSha]);

  await closePool();
  // A reviewed reply with no baseline offers the step, prefilled with the cited figures only.
  const before = await load();
  const step = before.packages[0]!.steps!.createBaseline!;
  expect(step).toMatchObject({ refId: inquiryId, registerSha256: reviewedSha, packageLabel: "Structural steel",
    prefill: { requiredWeek: 48, originalLeadWeeks: 40 } });
  expect(before.packages[0]!.steps!.rebaseline).toBeNull();
  expect(before.packages[0]!.baseline).toBeNull();

  const ctx = { db: getPool(), pilot: {} as never, operator: { userId: avery.userId, sessionId: "baseline" },
    binding, actor: avery, policy: { projects: [] }, ready: async () => undefined } as unknown as LiveContext;
  const input = { sha256: reviewedSha, origin: "Project week 1, the notice to proceed", startWeek: 16,
    startRationale: "Assumed release at the foundations milestone", requiredWeek: 48,
    requiredRationale: "The required-on-site week the documents cite", originalLeadWeeks: 40,
    leadRationale: "The supplier's own estimate in the reply",
    dependency: { kind: "sequential" as const, rationale: "One lead after one release" },
    reason: "Assumed release against the cited need-by week" };

  await expect(withLease(() => createBaselineFromWorkspace(ctx, randomUUID(), inquiryId, input)))
    .rejects.toThrow(/does not belong to this project/);
  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId, { ...input, sha256: "0".repeat(64) })))
    .rejects.toThrow(/Register is not reviewed with that exact digest/);
  // A blank or zero week never becomes a baseline: weeks are whole positive numbers, and an overlap of
  // nothing is sequential wearing an overlap label, so it is refused rather than recorded as zero.
  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId, { ...input, requiredWeek: 0 })))
    .rejects.toThrow();
  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId, { ...input, startWeek: 0 })))
    .rejects.toThrow();
  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId,
    { ...input, dependency: { kind: "overlap", weeks: -1, rationale: "Overlap only" } }))).rejects.toThrow();
  // An overlap of nothing is sequential wearing an overlap label, so the server refuses it too.
  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId,
    { ...input, dependency: { kind: "overlap", weeks: 0, rationale: "Overlap only" } }))).rejects.toThrow();

  const recorded = await withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId, input));
  expect(recorded.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(recorded.week).toBe(48);

  const after = await load();
  const pkg = after.packages[0]!;
  expect(pkg.baseline).toMatchObject({ baseline: { leadTimeBasis: "After approved submittals",
    startWeek: { kind: "assumption", value: 16 }, requiredWeek: { kind: "assumption", value: 48 },
    originalLeadWeeks: { kind: "assumption", value: 40 } } });
  expect(pkg.steps!.createBaseline).toBeNull();
  expect(pkg.steps!.rebaseline).toMatchObject({ priorBaselineVersion: 1, currentRequiredWeek: 48 });
  // The step is offered only while the reviewed reply states one lead-time basis; the baseline copies it.
  expect(pkg.baseline!.baseline.leadTimeBasis).toBe("After approved submittals");
  // Nothing is accepted into a forecast by recording the baseline: the reply is still awaiting review.
  expect(pkg.steps!.acceptInquiryRevision).toMatchObject({ digest: reviewedSha, priorRevisionId: null, nextWeek: 56 });

  await expect(withLease(() => createBaselineFromWorkspace(ctx, projectId, inquiryId, input)))
    .rejects.toThrow(/baseline already exists/);
});
