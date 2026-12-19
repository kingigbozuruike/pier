import { anthropicMessages } from "../model/anthropic";
import type { ObjectStore } from "../storage/object-store";
import { approveLiveInquiry, sendLiveInquiry, type LiveContext } from "./gmail-live-test";
import { approveLiveFollowup, sendLiveFollowup } from "./gmail-live-followup";
import { decideLiveIntake, inspectLiveIntakeMessage, recordLiveIntake } from "./gmail-live-intake";
import { approvedAddresses } from "./trade-directory";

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
  id: string) {
  await requireProjectRow(ctx, kind, id, projectId);
  if (!ctx.directory.length) throw new Error(ctx.directoryError ?? "No approved trade directory contact is configured.");
  const allowlist = approvedAddresses(ctx.directory);
  return kind === "inquiry" ? sendLiveInquiry(ctx, id, allowlist) : sendLiveFollowup(ctx, id, allowlist);
}

/** Reads the retained project message so the operator can attest the exact body before recording it. */
export async function inspectIntakeMessageFromWorkspace(ctx: LiveContext, messageId: string) {
  const inspected = await inspectLiveIntakeMessage(ctx, messageId.trim());
  return { messageId: inspected.messageId, threadId: inspected.threadId, bodySha256: inspected.sha256,
    from: inspected.from, subject: inspected.subject, text: inspected.text, attachments: inspected.attachments };
}

/**
 * One metered project-mode interpretation against the pilot ledger. The gateway project only
 * evaluates the read gate; the intake record itself stays unlinked until the operator decides.
 */
export async function recordIntakeFromWorkspace(ctx: LiveContext, projectId: string,
  input: { messageId: string; bodySha256: string; attachments?: boolean; documents?: boolean }, apiKey: string,
  store?: ObjectStore) {
  if (!apiKey) throw new Error("The model key is not configured, so an intake cannot be recorded.");
  requireDigest(input.bodySha256);
  void projectId;
  if (input.attachments) ctx.attachments = true;
  // One record at a time per message: two tabs must not both pay for an interpretation of the same body.
  const client = await ctx.db.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtext($1)) as locked",
      [`gc_intake:${input.messageId.trim()}`]);
    if (rows[0]?.locked !== true) throw new Error("Another tab is already recording this message.");
    try {
      const provider = anthropicMessages(apiKey);
      return await recordLiveIntake(ctx, { messageId: input.messageId.trim(), bodySha256: input.bodySha256 },
        { enabled: true, provider },
        { documents: { enabled: input.documents === true, provider }, store });
    } finally {
      await client.query("select pg_advisory_unlock(hashtext($1))", [`gc_intake:${input.messageId.trim()}`])
        .catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

export async function decideIntakeFromWorkspace(ctx: LiveContext, id: string, input: {
  kind: "create" | "link" | "reject"; proposalSha256: string; packagesSha256: string; readingsSha256?: string | null;
  name?: string; jobReference?: string; projectId?: string; reason: string;
}) {
  requireDigest(input.proposalSha256);
  requireDigest(input.packagesSha256);
  if (input.readingsSha256) requireDigest(input.readingsSha256);
  return decideLiveIntake(ctx, id, input as Parameters<typeof decideLiveIntake>[2]);
}
