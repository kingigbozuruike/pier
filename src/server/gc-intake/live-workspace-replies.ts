import { anthropicMessages } from "../model/anthropic";
import { inspectLiveMessage, recordLiveFollowupReply, recordLiveReply, reviewLiveFollowupReply, reviewLiveRegister,
  type LiveContext } from "./gmail-live-test";
import { requireDigest } from "./live-workspace-actions";

export type ReplyTarget = "inquiry" | "followup";

async function requireRowOfProject(ctx: LiveContext, target: ReplyTarget, refId: string, projectId: string) {
  const { rows } = await ctx.db.query<{ id: string }>(
    target === "inquiry"
      ? `select id from gc_gmail_test_inquiries
          where id = $1 and project_id = $2 and (org_id,binding_id) = ($3,$4)`
      : `select f.id from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
          where f.id = $1 and i.project_id = $2 and (f.org_id,f.binding_id) = ($3,$4)`,
    [refId, projectId, ctx.binding.orgId, ctx.binding.bindingId]);
  if (!rows[0]) throw new Error("The live row does not belong to this project.");
}

/** Reads the retained counterpart text so the operator can attest the exact body they reviewed. */
export async function inspectReplyFromWorkspace(ctx: LiveContext, projectId: string, target: ReplyTarget,
  refId: string, messageId: string) {
  await requireRowOfProject(ctx, target, refId, projectId);
  const inspected = await inspectLiveMessage(ctx, messageId.trim());
  return {
    messageId: inspected.messageId, bodySha256: inspected.bodySha256, from: inspected.from,
    subject: inspected.subject, rfcMessageId: inspected.rfcMessageId, text: inspected.text,
  };
}

export async function recordReplyFromWorkspace(ctx: LiveContext, projectId: string, target: ReplyTarget, refId: string,
  input: { messageId: string; counterpartSentMessageId: string; bodySha256: string }, apiKey: string) {
  if (!apiKey) throw new Error("The model key is not configured, so a reply cannot be recorded.");
  requireDigest(input.bodySha256);
  await requireRowOfProject(ctx, target, refId, projectId);
  const attestation = { counterpartSentMessageId: input.counterpartSentMessageId, bodySha256: input.bodySha256 };
  const model = { enabled: true as const, provider: anthropicMessages(apiKey) };
  const recorded = target === "inquiry"
    ? await recordLiveReply(ctx, refId, input.messageId.trim(), attestation, model)
    : await recordLiveFollowupReply(ctx, refId, input.messageId.trim(), attestation, model);
  return { sha256: recorded.sha256 };
}

export async function reviewReplyFromWorkspace(ctx: LiveContext, projectId: string, target: ReplyTarget, refId: string,
  sha256: string) {
  requireDigest(sha256);
  await requireRowOfProject(ctx, target, refId, projectId);
  if (target === "inquiry") await reviewLiveRegister(ctx, refId, sha256);
  else await reviewLiveFollowupReply(ctx, refId, sha256);
  return { reviewed: true };
}
