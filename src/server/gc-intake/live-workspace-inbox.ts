import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { inspectLiveMessage, type LiveContext } from "./gmail-live-test";
import { gmailAuthenticationLine } from "./gmail-authentication";
import { inspectIntakeMessageFromWorkspace, recordIntakeFromWorkspace, requireDigest } from "./live-workspace-actions";
import { inboxAuthentication, inboxScope, replyTargetFor, resolveInboxItem } from "./live-inbox";
import { recordReplyFromWorkspace } from "./live-workspace-replies";

/**
 * The inbox's two review flows, both driven from a row handle instead of a typed message id.
 *
 * Reviewing a project message reads its retained body and the parts it declares, and records nothing.
 * Recording the intake is the metered step the operator confirms. Reviewing a reply shows the sender
 * header, the Message-ID read from the message itself and Gmail's authentication result; recording it
 * attributes the reply to the inquiry on thread, references and sender match, and the operator's one
 * confirmation — the provider's own Message-ID is read here, never typed.
 */

export interface InboxMessageReview {
  from: string;
  subject: string;
  text: string;
  sha256: string;
  threadId: string;
  attachments: { filename: string; mimeType: string; sizeBytes: number }[];
}

/** The reply's own Message-ID header: exactly one, or the reply is not attributable from the message. */
export function singleMessageId(values: string[]) {
  const one = values.filter((value) => value.trim() !== "");
  if (one.length !== 1 || !/^<[^<>\s]{1,500}>$/.test(one[0]!.trim())) {
    throw new Error("Reply quarantined: counterpart_unattested");
  }
  return one[0]!.trim();
}

export async function inspectInboxMessageFromWorkspace(ctx: LiveContext, ref: string): Promise<InboxMessageReview> {
  const row = await resolveInboxItem(inboxScope(ctx), ref);
  if (row.kind !== "project_message") throw new Error("That row is a reply, not a project message.");
  const inspected = await inspectIntakeMessageFromWorkspace(ctx, row.provider_message_id);
  return { from: inspected.from, subject: inspected.subject, text: inspected.text, sha256: inspected.bodySha256,
    threadId: inspected.threadId, attachments: inspected.attachments };
}

export async function recordInboxIntakeFromWorkspace(ctx: LiveContext, projectId: string,
  input: { ref: string; bodySha256: string }, apiKey: string,
  gates: { attachments: boolean; documents: boolean }) {
  const row = await resolveInboxItem(inboxScope(ctx), input.ref);
  if (row.kind !== "project_message") throw new Error("That row is a reply, not a project message.");
  return recordIntakeFromWorkspace(ctx, projectId, { messageId: row.provider_message_id,
    bodySha256: input.bodySha256, attachments: gates.attachments, documents: gates.documents }, apiKey);
}

export interface InboxReplyReview {
  from: string;
  subject: string;
  text: string;
  sha256: string;
  /** The reply's own Message-ID, read from the message and shown as the attribution evidence. */
  rfcMessageId: string;
  authentication: ReturnType<typeof gmailAuthenticationLine>;
  authenticationPassed: boolean;
  receivedAt: Date | null;
  inquiryId: string;
  /** Whether this reply answers the inquiry or a follow-up Pier sent into the same thread. */
  target: "inquiry" | "followup";
}

export async function inspectInboxReplyFromWorkspace(ctx: LiveContext, ref: string): Promise<InboxReplyReview> {
  const row = await resolveInboxItem(inboxScope(ctx), ref);
  if (row.kind !== "inquiry_reply" || !row.inquiry_id) throw new Error("That row is not a reply to an inquiry.");
  const inspected = await inspectLiveMessage(ctx, row.provider_message_id);
  const evidence = await inboxAuthentication(ctx, row.provider_message_id);
  const rfcMessageId = singleMessageId(inspected.rfcMessageId);
  const target = await replyTargetFor(ctx, row.inquiry_id, evidence.inReplyTo);
  return { from: inspected.from.join(" "), subject: inspected.subject.join(" "), text: inspected.text,
    sha256: inspected.bodySha256, rfcMessageId, authentication: gmailAuthenticationLine(evidence.authentication),
    authenticationPassed: evidence.authentication.verdict === "pass",
    receivedAt: evidence.receivedAt ?? null, inquiryId: row.inquiry_id, target: target.target };
}

export async function recordInboxReplyFromWorkspace(ctx: LiveContext, projectId: string,
  input: { ref: string; bodySha256: string }, apiKey: string) {
  const row = await resolveInboxItem(inboxScope(ctx), input.ref);
  if (row.kind !== "inquiry_reply" || !row.inquiry_id) throw new Error("That row is not a reply to an inquiry.");
  requireDigest(input.bodySha256);
  await requireGmailRetentionHealthy(ctx.db);
  // The provider's Message-ID is read from the message here and revalidated with the thread, sender,
  // recipient and reference match inside the record. Nothing about the attribution comes from the form.
  const inspected = await inspectLiveMessage(ctx, row.provider_message_id);
  const evidence = await inboxAuthentication(ctx, row.provider_message_id);
  const target = await replyTargetFor(ctx, row.inquiry_id, evidence.inReplyTo);
  const recorded = await recordReplyFromWorkspace(ctx, projectId, target.target, target.refId, {
    messageId: row.provider_message_id, counterpartSentMessageId: singleMessageId(inspected.rfcMessageId),
    bodySha256: input.bodySha256,
  }, apiKey);
  return { ...recorded, inquiryId: row.inquiry_id, target: target.target };
}
