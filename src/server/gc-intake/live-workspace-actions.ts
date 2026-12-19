import { anthropicMessages } from "../model/anthropic";
import { approveLiveInquiry, sendLiveInquiry, type LiveContext } from "./gmail-live-test";
import { approveLiveFollowup, sendLiveFollowup } from "./gmail-live-followup";
import { decideLiveIntake, inspectLiveIntakeMessage, recordLiveIntake } from "./gmail-live-intake";

const digest = /^[a-f0-9]{64}$/;

export function requireDigest(sha256: string) {
  if (!digest.test(sha256)) throw new Error("Review the current exact message before acting.");
  return sha256;
}

async function requireProjectRow(ctx: LiveContext, kind: "inquiry" | "followup", id: string, projectId: string) {
  const { rows } = await ctx.db.query<{ id: string }>(
    kind === "inquiry"
      ? `select id from gc_gmail_test_inquiries
          where id = $1 and project_id = $2 and (org_id,binding_id) = ($3,$4)`
      : `select f.id from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
          where f.id = $1 and i.project_id = $2 and (f.org_id,f.binding_id) = ($3,$4)`,
    [id, projectId, ctx.binding.orgId, ctx.binding.bindingId],
  );
  if (!rows[0]) throw new Error("The live draft does not belong to this project.");
}

export async function approveDraftFromWorkspace(ctx: LiveContext, projectId: string, kind: "inquiry" | "followup",
  id: string, sha256: string) {
  requireDigest(sha256);
  await requireProjectRow(ctx, kind, id, projectId);
  if (kind === "inquiry") await approveLiveInquiry(ctx, id, sha256);
  else await approveLiveFollowup(ctx, id, sha256);
  return { kind, id, status: "approved" as const };
}

export async function deliverDraftFromWorkspace(ctx: LiveContext, projectId: string, kind: "inquiry" | "followup",
  id: string, recipient: string) {
  await requireProjectRow(ctx, kind, id, projectId);
  return kind === "inquiry" ? sendLiveInquiry(ctx, id, recipient) : sendLiveFollowup(ctx, id, recipient);
}

/** Reads the retained project message so the operator can attest the exact body before recording it. */
export async function inspectIntakeMessageFromWorkspace(ctx: LiveContext, messageId: string) {
  const inspected = await inspectLiveIntakeMessage(ctx, messageId.trim());
  return { messageId: inspected.messageId, bodySha256: inspected.sha256, from: inspected.from,
    subject: inspected.subject, text: inspected.text };
}

/**
 * One metered project-mode interpretation against the pilot ledger. The gateway project only
 * evaluates the read gate; the intake record itself stays unlinked until the operator decides.
 */
export async function recordIntakeFromWorkspace(ctx: LiveContext, projectId: string,
  input: { messageId: string; bodySha256: string }, apiKey: string) {
  if (!apiKey) throw new Error("The model key is not configured, so an intake cannot be recorded.");
  requireDigest(input.bodySha256);
  return recordLiveIntake(ctx, { gateProjectId: projectId, messageId: input.messageId.trim(),
    bodySha256: input.bodySha256 }, { enabled: true, provider: anthropicMessages(apiKey) });
}

export async function decideIntakeFromWorkspace(ctx: LiveContext, id: string, input: {
  kind: "create" | "link" | "reject"; proposalSha256: string; name?: string; jobReference?: string;
  projectId?: string; reason: string;
}) {
  requireDigest(input.proposalSha256);
  return decideLiveIntake(ctx, id, input as Parameters<typeof decideLiveIntake>[2]);
}
