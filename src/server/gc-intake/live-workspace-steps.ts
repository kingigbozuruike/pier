import { z } from "zod";
import { acceptLiveForecastRevision, acceptLiveFollowupForecast, closeLiveFollowup,
  createLiveForecastBaseline } from "./gmail-live-forecast";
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

const basisText = z.string().trim().min(1).max(1000);
const basisWeek = z.number().int().min(1).max(10_000);
const overlapWeek = z.number().int().min(0).max(10_000);

/**
 * Record the first forecast baseline from the reviewed reply. The package is read from the inquiry
 * row, never taken from the form, and the cited lead-time basis and lead weeks still come from the
 * reviewed digest; the operator supplies only the release and need-by assumptions, exactly as the
 * guarded CLI does from its baseline file.
 */
export async function createBaselineFromWorkspace(ctx: LiveContext, projectId: string, inquiryId: string, input: {
  sha256: string; origin: string; startWeek: number; startRationale: string; requiredWeek: number;
  requiredRationale: string; originalLeadWeeks: number; leadRationale: string;
  dependency: { kind: "sequential" | "overlap" | "unknown"; weeks?: number; rationale: string }; reason: string;
}) {
  requireDigest(input.sha256);
  await requireInquiryOfProject(ctx, inquiryId, projectId);
  const { rows } = await ctx.db.query<{ package_code: string | null }>(
    `select package_code from gc_gmail_test_inquiries where id = $1 and (org_id,binding_id) = ($2,$3)`,
    [inquiryId, ctx.binding.orgId, ctx.binding.bindingId]);
  const packageCode = rows[0]?.package_code;
  if (!packageCode) throw new Error("The inquiry does not pin a package, so no forecast can be based on it.");
  const baseline = await createLiveForecastBaseline(ctx, inquiryId, input.sha256, {
    packageCode,
    timeBasis: { unit: "project_week", origin: basisText.parse(input.origin) },
    startWeek: { kind: "assumption", value: basisWeek.parse(input.startWeek), rationale: basisText.parse(input.startRationale) },
    requiredWeek: { kind: "assumption", value: basisWeek.parse(input.requiredWeek),
      rationale: basisText.parse(input.requiredRationale) },
    originalLeadWeeks: { kind: "assumption", value: basisWeek.parse(input.originalLeadWeeks),
      rationale: basisText.parse(input.leadRationale) },
    dependency: input.dependency.kind === "overlap"
      ? { kind: "overlap", weeks: overlapWeek.parse(input.dependency.weeks), rationale: basisText.parse(input.dependency.rationale) }
      : { kind: input.dependency.kind, rationale: basisText.parse(input.dependency.rationale) },
    reason: basisText.parse(input.reason),
  });
  return { sha256: baseline.sha256, week: baseline.baseline.baseline.requiredWeek.value };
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
