import { approveLiveInquiry, sendLiveInquiry, type LiveContext } from "./gmail-live-test";
import { approveLiveFollowup, sendLiveFollowup } from "./gmail-live-followup";

const digest = /^[a-f0-9]{64}$/;

export function requireDigest(sha256: string) {
  if (!digest.test(sha256)) throw new Error("Review the current exact message before acting.");
  return sha256;
}

export async function approveDraftFromWorkspace(ctx: LiveContext, kind: "inquiry" | "followup", id: string, sha256: string) {
  requireDigest(sha256);
  if (kind === "inquiry") await approveLiveInquiry(ctx, id, sha256);
  else await approveLiveFollowup(ctx, id, sha256);
  return { kind, id, status: "approved" as const };
}

export async function deliverDraftFromWorkspace(ctx: LiveContext, kind: "inquiry" | "followup", id: string, recipient: string) {
  return kind === "inquiry" ? sendLiveInquiry(ctx, id, recipient) : sendLiveFollowup(ctx, id, recipient);
}
