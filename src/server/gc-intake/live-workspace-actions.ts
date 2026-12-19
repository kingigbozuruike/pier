import { approveLiveInquiry, sendLiveInquiry, type LiveContext } from "./gmail-live-test";
import { approveLiveFollowup, sendLiveFollowup } from "./gmail-live-followup";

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
