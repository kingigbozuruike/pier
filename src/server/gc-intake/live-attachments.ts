import { createHash } from "node:crypto";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import type { GmailAttachmentPart, GmailHeaderPage, GmailReadOnlyConnector } from "../mail/gmail-readonly";
import { readAttachmentText } from "./attachment-text";
import type { LiveContext } from "./gmail-live-test";

/** A message can carry at most this many readable attachment parts, and no file above 2 MiB. */
export const maxAttachments = 5;
export const maxAttachmentBytes = 2 * 1024 * 1024;

export type LiveAttachment =
  | { state: "text_read"; filename: string; mimeType: string; sizeBytes: number; sha256: string;
    text: string; textSha256: string; truncated: boolean }
  | { state: "unsupported_type" | "unreadable"; filename: string; mimeType: string; sizeBytes: number;
    sha256: string; reason: string };

export interface LiveAttachmentRead { attachments: LiveAttachment[]; declared: number }

/** The exact bytes of each file beside its evidence, so an intake can keep them pre-project. */
export interface LiveAttachmentSource { attachment: LiveAttachment; bytes: Buffer }
export interface LiveAttachmentSourceRead { sources: LiveAttachmentSource[]; declared: number }

const readable = (part: GmailAttachmentPart) => part.size >= 1 && part.size <= maxAttachmentBytes;

/**
 * Read the attachment parts of the message that was just attested. The body digest already pins the
 * message, so these are that message's own parts; each file is bounded, digested over the exact
 * bytes read, and reduced to text or an explicit reason. Nothing is interpreted here.
 */
export async function readLiveAttachmentSources(
  connector: GmailReadOnlyConnector, ctx: LiveContext, metadata: GmailHeaderPage[number],
): Promise<LiveAttachmentSourceRead> {
  const eligible = async () => { await requireGmailRetentionHealthy(ctx.db); };
  const declared = await connector.listTestAttachments(ctx.operator, metadata, ctx.ready, eligible);
  const parts = declared.filter(readable).slice(0, maxAttachments);
  const sources: LiveAttachmentSource[] = [];
  for (const part of parts) {
    let bytes: Buffer;
    try {
      bytes = await connector.readTestAttachment(ctx.operator, metadata, part, ctx.ready, eligible);
    } catch (error) {
      // A lease refusal is not about this file: if retention is unhealthy the whole read must stop
      // rather than be reported as one unreadable attachment and quietly skipped.
      const reason = error instanceof Error ? error.message : "";
      if (/retention|paused|lease/i.test(reason)) throw error;
      // Otherwise the operator can act on a named file; the provider's own reason stays out of the screen.
      throw new Error(`Attachment unreadable: ${part.filename}`);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const read = await readAttachmentText({ mimeType: part.mimeType, bytes });
    sources.push({ bytes, attachment: read.state === "text_read"
      ? { state: "text_read", filename: part.filename, mimeType: part.mimeType, sizeBytes: part.size, sha256,
        text: read.text, textSha256: read.textSha256, truncated: read.truncated }
      : { state: read.state, filename: part.filename, mimeType: part.mimeType, sizeBytes: part.size, sha256,
        reason: read.reason } });
  }
  return { sources, declared: declared.length };
}

export async function readLiveAttachments(
  connector: GmailReadOnlyConnector, ctx: LiveContext, metadata: GmailHeaderPage[number],
): Promise<LiveAttachmentRead> {
  const { sources, declared } = await readLiveAttachmentSources(connector, ctx, metadata);
  return { attachments: sources.map((source) => source.attachment), declared };
}
