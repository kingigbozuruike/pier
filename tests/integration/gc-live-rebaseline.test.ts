import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { approveLiveFollowup, sendLiveFollowup } from "../../src/server/gc-intake/gmail-live-followup";
import { requestInternalConfirmation } from "../../src/server/gc-intake/live-internal-requests";
import { rebaselineFromWorkspace, requestConfirmationFromWorkspace, resolveConfirmationFromWorkspace } from "../../src/server/gc-intake/live-workspace-steps";
import { acceptRevisionFromWorkspace } from "../../src/server/gc-intake/live-workspace-steps";
import { deriveProcurementForecast, type ProcurementBaseline } from "../../src/server/gc-intake/procurement-forecast";
import type { ReplyPackageFacts } from "../../src/server/gc-intake/reply-facts";
import { exportWorkspaceAuditCsv, exportWorkspaceRegisterCsv } from "../../src/server/gc-intake/workspace-export";
import { loadGcWorkspace } from "../../src/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "../../src/server/gc-intake/workspace-live";
import { canonicalHash } from "../../src/server/sourcing/canonical";
import { avery, jordan, ORG_A } from "./helpers";

const assumed = (value: number) => ({ kind: "assumption" as const, value, rationale: "Fictional plan" });
const source = { artifactId: "gmail:register", providerSourceId: "lead_weeks", location: "Lead weeks: line 1" };
const evidence = (lead: number, certainty: "estimate" | null = "estimate"): ReplyPackageFacts => ({
  code: "steel", leadWeeks: { state: "found", value: lead, source },
  basis: { state: "found", value: "After approved submittals", source },
  certainty: certainty ? { state: "found", value: certainty, source } : { state: "missing", source },
  exclusions: { state: "missing", source },
});
const baseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(10), requiredWeek: assumed(48), originalLeadWeeks: assumed(34),
  dependency: { kind: "sequential", rationale: "Released after the design" },
  leadTimeBasis: "After approved submittals",
};
const revision = (id: string, lead: number, registerSha256: string, certainty: "estimate" | null = "estimate") => ({
  id, priorRevisionId: null, registerSha256, replyMessageId: `<reply-${id}@example.invalid>`,
  evidence: evidence(lead, certainty),
  result: deriveProcurementForecast({ baseline, current: evidence(lead, certainty) }),
  reason: "Accept the fictional reply", acceptedBy: avery.userId, acceptedAt: new Date().toISOString(),
});
const register = (messageId: string) => ({
  messageId, threadId: "thread-1", correlatedTo: "<pier-test-1@pier.local>",
  attestation: { counterpartSentMessageId: `<reply-${messageId}@example.invalid>`, bodySha256: "a".repeat(64), attestedBy: avery.userId },
  proposal: { facts: [
    { field: "lead_weeks", state: "provisional" as const, evidence: [{ value: 34, quote: "Lead weeks: 34",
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

it("re-baselines a changed need-by date, keeps version 1 as history and requires a renewed approval", async () => {
  const db = getPool();
  const bindingId = randomUUID();
  const binding = { orgId: ORG_A, bindingId, email: `pilot-${bindingId}@example.invalid` };
  const projectId = randomUUID();
  await db.query("insert into projects (id,org_id,name,created_by) values ($1,$2,'Rebaseline Pilot',$3)",
    [projectId, ORG_A, avery.userId]);
  await db.query("insert into project_members (org_id,project_id,user_id) values ($1,$2,$3)", [ORG_A, projectId, avery.userId]);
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
    subject: "Pier test inquiry SUM-201: lead times", bodyText: "Fictional test inquiry only.",
    rfcMessageId: "<pier-test-1@pier.local>", returnBy: "2026-01-02", projectId,
    source: { messageId: "msg-1", proposalSha256: "a".repeat(64) } };
  const reviewed = register("msg-2");
  const reviewedSha = canonicalHash(reviewed);
  const first = revision(randomUUID(), 34, "c".repeat(64), null);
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

  const ctx = { db: getPool(), pilot: {} as never, operator: { userId: avery.userId, sessionId: "rebaseline" },
    binding, actor: avery, policy: { projects: [] }, ready: async () => undefined } as unknown as LiveContext;

  const before = (await load()).packages[0]!;
  expect(before.readiness?.state).toBe("at_risk");
  expect(before.readiness?.gates.find((gate) => gate.gate === "release_basis")?.status).toBe("met");
  expect(before.readiness?.gates.find((gate) => gate.gate === "bid_status")?.status).toBe("at_risk");
  expect(before.readiness?.gates.find((gate) => gate.gate === "forecast_vs_need")?.status).toBe("unknown");
  expect(before.readiness?.gates.find((gate) => gate.gate === "approval")?.status).toBe("unknown");
  expect(before.baseline).toMatchObject({ version: 1 });
  expect(before.steps?.rebaseline).toEqual({ priorBaselineVersion: 1, currentRequiredWeek: 48 });
  // The inquiry asked for a reply by 2026-01-02 and none is recorded: the step proposes a chase.
  expect(before.steps?.draftFollowup?.prefill?.basis).toContain("2026-01-02 passed");
  expect(before.steps?.draftFollowup?.prefill?.basis).toContain("lead-time certainty is still missing");
  expect(before.steps?.draftFollowup?.prefill?.selection).toBe("Whether those figures are an estimate or a commitment");
  expect(before.steps?.draftFollowup?.prefill?.bodyText).toContain("return-by date of 2026-01-02 has passed");
  expect(before.steps?.draftFollowup?.prefill?.bodyText).toContain("the record still has no lead-time certainty");
  expect(before.steps?.draftFollowup?.prefill?.bodyText).toContain("After approved submittals");

  // A recorded clarification pinned to version 1 is what a re-baseline invalidates.
  const followupId = randomUUID();
  const followupEnvelope = { purpose: "pier_gmail_test_followup", from: binding.email, to: "trade@example.invalid",
    subject: "Re: Pier test inquiry", bodyText: "Please confirm.", rfcMessageId: "<pier-test-2@pier.local>",
    inReplyTo: "<pier-test-1@pier.local>", references: "<pier-test-1@pier.local>", projectId,
    source: { inquiryId, threadId: "18f0c0ffee7654321", forecastRevisionId: first.id, registerSha256: "c".repeat(64),
      ownerId: avery.userId }, objective: "Confirm the lead", selection: "Lead time", returnBy: "2026-01-09" };
  await db.query(
    `insert into gc_gmail_test_followups
       (id,org_id,binding_id,inquiry_id,forecast_revision_id,envelope,envelope_sha256,status,created_by,approved_by,approved_at)
     values ($1,$2,$3,$4,$5,$6,$7,'approved',$8,$8,clock_timestamp())`,
    [followupId, ORG_A, bindingId, inquiryId, first.id, followupEnvelope, canonicalHash(followupEnvelope), avery.userId]);
  expect((await load()).packages[0]!.decision?.status).toBe("approved");

  await expect(withLease(() => rebaselineFromWorkspace(ctx, projectId, inquiryId, { priorBaselineVersion: 1,
    requiredWeek: 48, reason: "Same week" }))).rejects.toThrow(/unchanged/);
  await expect(withLease(() => rebaselineFromWorkspace(ctx, projectId, inquiryId, { priorBaselineVersion: 2,
    requiredWeek: 60, reason: "Owner moved it" }))).rejects.toThrow(/moved/);
  const moved = await withLease(() => rebaselineFromWorkspace(ctx, projectId, inquiryId, { priorBaselineVersion: 1,
    requiredWeek: 60, reason: "Owner moved the need-by week to 60" }));
  expect(moved).toMatchObject({ version: 2, requiredWeek: 60 });

  const after = (await load()).packages[0]!;
  expect(after.baseline).toMatchObject({ version: 2 });
  expect(after.baseline?.baseline.requiredWeek.value).toBe(60);
  expect(after.baseline?.history).toHaveLength(1);
  expect(after.baseline?.history?.[0]).toMatchObject({ version: 1, requiredWeek: 48 });
  expect(after.baseline?.history?.[0]?.supersededReason).toContain("need-by");
  // Version 1's revision is history now: no forecast stands against version 2 until evidence is re-accepted.
  expect(after.current).toBeNull();
  expect(after.revisions).toHaveLength(1);
  expect(after.revisions[0]).toMatchObject({ baselineVersion: 1 });
  expect(after.decision?.status).toBe("stale");
  expect(after.readiness?.gates.find((gate) => gate.gate === "approval")?.status).toBe("blocked");
  expect(after.readiness?.gates.find((gate) => gate.gate === "forecast_vs_need")?.status).toBe("unknown");
  expect(after.steps?.rebaseline).toEqual({ priorBaselineVersion: 2, currentRequiredWeek: 60 });

  // The same reviewed evidence is accepted again against version 2, and the forecast follows the new need.
  const reaccepted = await withLease(() => acceptRevisionFromWorkspace(ctx, projectId, { kind: "inquiry",
    refId: inquiryId, priorRevisionId: null, sha256: reviewedSha, reason: "Re-baselined against the new need-by week" }));
  expect(reaccepted.revisionId).toBeTruthy();
  const settled = (await load()).packages[0]!;
  expect(settled.current?.baselineVersion).toBe(2);
  expect(settled.current?.result.forecast?.week).toBe(44);
  expect(settled.decision?.status).toBe("stale");
  expect(settled.readiness?.gates.find((gate) => gate.gate === "forecast_vs_need")?.status).toBe("met");

  const csv = exportWorkspaceRegisterCsv(await load());
  const header = csv.split("\r\n")[0]!.split(",");
  expect(header.slice(-8)).toEqual(["release_readiness", "readiness_release_basis", "readiness_bid", "readiness_approval",
    "readiness_release_milestone", "readiness_forecast_vs_need", "latest_release_week", "baseline_version"]);
  const row = csv.split("\r\n")[1]!.split(",");
  expect(row[header.indexOf("baseline_version")]).toBe("2");
  expect(row[header.indexOf("readiness_release_basis")]).toBe("met");
  expect(row[header.indexOf("readiness_approval")]).toBe("blocked");
  expect(row[header.indexOf("latest_release_week")]).toBe("26");

  const audit = exportWorkspaceAuditCsv(await load()).split("\r\n");
  expect(audit[0]).toBe("project_id,occurred_at,event_type,event_label,entity_type,entity_id,actor,digest,metadata");
  expect(audit.slice(1).join("\n")).toContain("Forecast revision accepted");
  expect(audit.slice(1).join("\n")).toContain(projectId);

  // A follow-up pinned to the old baseline version is stale for the send and approve guards too, so the
  // database refuses it exactly where the screen already says it must be renewed.
  await expect(sendLiveFollowup(ctx, followupId, ["trade@example.invalid"]))
    .rejects.toThrow(/not an approved exact send/);
  await db.query("update gc_gmail_test_followups set status = 'draft', approved_by = null, approved_at = null where id = $1",
    [followupId]);
  await expect(approveLiveFollowup(ctx, followupId, canonicalHash(followupEnvelope)))
    .rejects.toThrow(/not approvable/);


  // Internal confirmation: a project member, a due date, and no email.
  await expect(requestConfirmationFromWorkspace(ctx, projectId, { inquiryId, question: "Confirm the scope",
    missingFacts: [], assigneeId: jordan.userId, dueOn: "2026-12-30" })).rejects.toThrow(/project member/);
  const request = await requestConfirmationFromWorkspace(ctx, projectId, { inquiryId, question: "Confirm the steel scope",
    missingFacts: ["exclusions"], assigneeId: avery.userId, dueOn: "2026-12-30" });
  expect(request.assigneeName).toBe("Avery Chen");
  const hinted = (await load()).packages[0]!;
  expect(hinted.steps?.internalRequests).toHaveLength(1);
  expect(hinted.steps?.internalRequests[0]).toMatchObject({ question: "Confirm the steel scope", status: "open",
    missingFacts: ["exclusions"], dueOn: "2026-12-30" });
  expect(hinted.steps?.requestConfirmation?.suggestedQuestion).toBeTruthy();
  await expect(resolveConfirmationFromWorkspace(ctx, randomUUID(), hinted.steps!.internalRequests[0]!.id, {
    status: "answered", note: "Wrong project" })).rejects.toThrow(/not open/);
  await resolveConfirmationFromWorkspace(ctx, projectId, request.id, { status: "withdrawn", note: "Not needed after all" });
  expect((await load()).packages[0]!.steps?.internalRequests[0]).toMatchObject({ status: "withdrawn" });

  await expect(requestInternalConfirmation(ctx, randomUUID(), { inquiryId, question: "Wrong project",
    missingFacts: [], assigneeId: avery.userId, dueOn: "2026-12-30" })).rejects.toThrow(/does not belong/);
});

