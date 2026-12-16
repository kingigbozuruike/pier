import { createHash } from "node:crypto";
import { omitOversizedAttachments, type MailAdapter, type Mailbox, type RawInboundMessage, type SendOutcome, type SendRequest } from "./adapter";

type Status = SendOutcome["status"];

function copyMessage(message: RawInboundMessage): RawInboundMessage {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  return {
    ...message,
    receivedAt: message.receivedAt instanceof Date ? new Date(message.receivedAt) : message.receivedAt,
    rawHeaders: message.rawHeaders && Object.getPrototypeOf(message.rawHeaders) === Object.prototype
      ? { ...message.rawHeaders } : message.rawHeaders,
    attachments: Array.isArray(message.attachments) ? message.attachments.map((part) =>
      part && typeof part === "object" && !Array.isArray(part)
        ? { ...part, bytes: Buffer.isBuffer(part.bytes) ? Buffer.from(part.bytes) : part.bytes }
        : part) : message.attachments,
  };
}

export class SyntheticMailAdapter implements MailAdapter {
  private readonly outcomes = new Map<string, SendOutcome>();
  private readonly inbound = new Map<string, RawInboundMessage[]>();
  private readonly sent: SendRequest[] = [];

  constructor(private readonly options: {
    byRecipient?: Readonly<Record<string, Status>>;
    byMessage?: Readonly<Record<string, Status>>;
  } = {}) {}

  get sends(): readonly SendRequest[] {
    return structuredClone(this.sent);
  }

  async send(request: SendRequest): Promise<SendOutcome> {
    const { mailbox, idempotencyKey, recipientEmail } = request;
    if (!mailbox.enabled || mailbox.provider !== "synthetic") return { status: "failed", reason: "Not a synthetic mailbox" };
    const key = idempotencyKey + ":" + mailbox.orgId + ":" + mailbox.id;
    const existing = this.outcomes.get(key);
    if (existing) return structuredClone(existing);

    const status = this.options.byMessage?.[idempotencyKey] ?? this.options.byRecipient?.[recipientEmail.toLowerCase()]
      ?? "provider_accepted";
    const token = createHash("sha256").update(key).digest("hex");
    const outcome: SendOutcome = status === "provider_accepted"
      ? { status, messageId: "synthetic-message-" + token, threadId: "synthetic-thread-" + token, receipt: { synthetic: true } }
      : { status, reason: "Synthetic provider outcome: " + status };
    this.sent.push(structuredClone(request));
    this.outcomes.set(key, outcome);
    return structuredClone(outcome);
  }

  pushInbound(mailbox: Mailbox, message: RawInboundMessage): void {
    if (mailbox.provider !== "synthetic") throw new Error("Not a synthetic mailbox");
    const key = mailbox.orgId + ":" + mailbox.id;
    const messages = this.inbound.get(key) ?? [];
    messages.push(copyMessage(omitOversizedAttachments(message)));
    this.inbound.set(key, messages);
  }

  async pollInbound(mailbox: Mailbox): Promise<RawInboundMessage[]> {
    if (!mailbox.enabled || mailbox.provider !== "synthetic") throw new Error("Not an authorized synthetic mailbox");
    return (this.inbound.get(mailbox.orgId + ":" + mailbox.id) ?? []).map(copyMessage);
  }
}
