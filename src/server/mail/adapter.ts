export type MailProvider = "synthetic" | "live_gated";

export interface Mailbox {
  id: string;
  orgId: string;
  provider: MailProvider;
  address: string;
  displayName: string;
  enabled: boolean;
  liveSendEnabled: boolean;
}

export interface SendRequest {
  mailbox: Mailbox;
  idempotencyKey: string;
  recipientName: string;
  recipientEmail: string;
  subject: string;
  bodyText: string;
  rfqReference: string;
}

export type SendOutcome =
  | { status: "provider_accepted"; messageId: string; threadId: string; receipt?: Record<string, unknown> }
  | { status: "bounced" | "failed" | "uncertain"; reason: string; receipt?: Record<string, unknown> };

export const MAX_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface RawInboundMessage {
  providerMessageId: string;
  providerThreadId?: string;
  inReplyTo?: string;
  senderEmail: string;
  senderName?: string;
  recipientEmail: string;
  subject: string;
  bodyText: string;
  rawHeaders?: Record<string, string>;
  receivedAt: Date;
  attachments?: { filename: string; contentType: string; bytes: Buffer }[];
  /** Size of an oversized part omitted by the adapter before handing off the message. */
  oversizedAttachmentBytes?: number;
  envelopeKind?: "bounce";
}

export function omitOversizedAttachments(message: RawInboundMessage): RawInboundMessage {
  const parts = message?.attachments;
  const oversizedAttachmentBytes = message?.oversizedAttachmentBytes
    ?? (Array.isArray(parts)
      ? parts.find((part) => Buffer.isBuffer(part?.bytes) && part.bytes.length > MAX_INBOUND_ATTACHMENT_BYTES)?.bytes.length
      : undefined);
  return oversizedAttachmentBytes === undefined ? message : { ...message, oversizedAttachmentBytes, attachments: undefined };
}

export interface MailAdapter {
  send(request: SendRequest): Promise<SendOutcome>;
  pollInbound(mailbox: Mailbox): Promise<RawInboundMessage[]>;
}
