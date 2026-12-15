import type { MailAdapter, Mailbox, RawInboundMessage, SendOutcome, SendRequest } from "./adapter";

export class LiveGatedMailAdapter implements MailAdapter {
  constructor(private readonly options: { enabled: boolean; transport: MailAdapter } | null = null) {}

  private authorized(mailbox: Mailbox): MailAdapter | null {
    return this.options?.enabled && mailbox.enabled && mailbox.liveSendEnabled && mailbox.provider === "live_gated"
      ? this.options.transport : null;
  }

  async send(request: SendRequest): Promise<SendOutcome> {
    const transport = this.authorized(request.mailbox);
    return transport ? transport.send(request) : { status: "failed", reason: "Live mail is disabled" };
  }

  async pollInbound(mailbox: Mailbox): Promise<RawInboundMessage[]> {
    const transport = this.authorized(mailbox);
    if (!transport) throw new Error("Live mail is disabled");
    return transport.pollInbound(mailbox);
  }
}
