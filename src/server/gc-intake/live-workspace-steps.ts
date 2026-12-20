import { acceptLiveForecastRevision, acceptLiveFollowupForecast, closeLiveFollowup } from "./gmail-live-forecast";
import { draftLiveFollowup } from "./gmail-live-followup";
import type { LiveContext } from "./gmail-live-test";
import { requestInternalConfirmation, resolveInternalConfirmation } from "./live-internal-requests";
import { rebaselineLiveForecast } from "./live-rebaseline";
import { requireDigest } from "./live-workspace-actions";

async function requireInquiryOfProject(ctx: LiveContext, inquiryId: string, projectId: string) {
  const { rows } = await ctx.db.query<{ id: string }>(
    `select id from gc_gmail_test_inquiries
      where id = $1 and project_id = $2 and (org_id,binding_id) = ($3,$4)`,
    [inquiryId, projectId, ctx.binding.orgId, ctx.binding.bindingId]);
  if (!rows[0]) throw new Error("The live row does not belong to this project.");
}

async function requireFollowupOfProject(ctx: LiveContext, followupId: string, projectId: string) {
  const { rows } = await ctx.db.query<{ id: string }>(
    `select f.id from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where f.id = $1 and i.project_id = $2 and (f.org_id,f.binding_id) = ($3,$4)`,
    [followupId, projectId, ctx.binding.orgId, ctx.binding.bindingId]);
  if (!rows[0]) throw new Error("The live row does not belong to this project.");
}

export async function draftFollowupFromWorkspace(ctx: LiveContext, projectId: string, inquiryId: string, input: {
  forecastRevisionId: string; objective: string; selection: string; bodyText: string;
}) {
  await requireInquiryOfProject(ctx, inquiryId, projectId);
  const draft = await draftLiveFollowup(ctx, inquiryId, input);
  return { id: draft.id, sha256: draft.sha256 };
}

export async function acceptRevisionFromWorkspace(ctx: LiveContext, projectId: string, input: {
  kind: "inquiry" | "followup"; refId: string; priorRevisionId: string | null; sha256: string; reason: string;
}) {
  requireDigest(input.sha256);
  if (input.kind === "inquiry") {
    await requireInquiryOfProject(ctx, input.refId, projectId);
    const revision = await acceptLiveForecastRevision(ctx, input.refId,
      { registerSha256: input.sha256, priorRevisionId: input.priorRevisionId, reason: input.reason });
    return { revisionId: revision.id };
  }
  await requireFollowupOfProject(ctx, input.refId, projectId);
  if (!input.priorRevisionId) throw new Error("The follow-up revision to accept is missing.");
  const revision = await acceptLiveFollowupForecast(ctx, input.refId,
    { reviewedSha256: input.sha256, priorRevisionId: input.priorRevisionId, reason: input.reason });
  return { revisionId: revision.id };
}

/** The owner moved the need-by date: append the next baseline version and keep the last as history. */
export async function rebaselineFromWorkspace(ctx: LiveContext, projectId: string, inquiryId: string, input: {
  priorBaselineVersion: number; requiredWeek: number; reason: string;
}) {
  await requireInquiryOfProject(ctx, inquiryId, projectId);
  const result = await rebaselineLiveForecast(ctx, inquiryId, input);
  return { version: result.version, requiredWeek: result.baseline.baseline.requiredWeek.value, sha256: result.sha256 };
}

export async function requestConfirmationFromWorkspace(ctx: LiveContext, projectId: string, input: {
  inquiryId: string; question: string; missingFacts: string[]; assigneeId: string; dueOn: string;
}) {
  return requestInternalConfirmation(ctx, projectId, input);
}

export async function resolveConfirmationFromWorkspace(ctx: LiveContext, projectId: string, requestId: string, input: {
  status: "answered" | "withdrawn"; note: string;
}) {
  return resolveInternalConfirmation(ctx, projectId, requestId, input);
}

export async function closeFollowupFromWorkspace(ctx: LiveContext, projectId: string, followupId: string, input: {
  forecastRevisionId: string; assessmentSha256: string; resolution: "resolved" | "unresolved"; note: string;
}) {
  requireDigest(input.assessmentSha256);
  await requireFollowupOfProject(ctx, followupId, projectId);
  return closeLiveFollowup(ctx, followupId, input);
}
