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
  envelopeKind?: "bounce";
}

export interface MailAdapter {
  send(request: SendRequest): Promise<SendOutcome>;
  pollInbound(mailbox: Mailbox): Promise<RawInboundMessage[]>;
}
