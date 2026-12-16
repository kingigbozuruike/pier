import { describe, expect, it, vi } from "vitest";
import type { Mailbox, RawInboundMessage, SendRequest } from "../../src/server/mail/adapter";
import { LiveGatedMailAdapter } from "../../src/server/mail/live-gated";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { classifyReply } from "../../src/server/sourcing/ingestion";

const mailbox: Mailbox = {
  id: "mailbox", orgId: "org", provider: "synthetic", address: "purchasing@example.com", displayName: "Synthetic buyer",
  enabled: true, liveSendEnabled: false,
};
const request: SendRequest = {
  mailbox, idempotencyKey: "request-1", recipientName: "Vendor", recipientEmail: "vendor@example.com",
  subject: "Request for quote", bodyText: "Please quote this line.", rfqReference: "RFQ-ABCD-EFGH",
};
const inbound: RawInboundMessage = {
  providerMessageId: "reply-1", senderEmail: request.recipientEmail, recipientEmail: mailbox.address,
  subject: request.subject, bodyText: "", receivedAt: new Date(),
};

describe("mail adapter and reply classification", () => {
  it("simulates outcomes with per-message overrides and idempotency", async () => {
    const adapter = new SyntheticMailAdapter({
      byRecipient: { [request.recipientEmail]: "bounced" }, byMessage: { "request-2": "uncertain" },
    });
    const bounced = await adapter.send(request);
    expect(bounced.status).toBe("bounced");
    expect(await adapter.send(request)).toEqual(bounced);
    expect(await adapter.send({ ...request, idempotencyKey: "request-2" })).toMatchObject({ status: "uncertain" });
    expect(adapter.sends).toHaveLength(2);
    expect(await adapter.send({ ...request, mailbox: { ...mailbox, enabled: false } })).toMatchObject({ status: "failed" });
  });

  it("polls only the designated mailbox and keeps attachment bytes intact", async () => {
    const adapter = new SyntheticMailAdapter();
    expect(await adapter.pollInbound(mailbox)).toEqual([]);
    adapter.pushInbound(mailbox, { ...inbound, attachments: [{ filename: "quote.pdf", contentType: "application/pdf", bytes: Buffer.from("%PDF-1.7") }] });
    const [message] = await adapter.pollInbound(mailbox);
    message!.attachments![0]!.bytes.fill(0);
    const [again] = await adapter.pollInbound(mailbox);
    expect(again!.attachments![0]!.bytes.toString()).toBe("%PDF-1.7");
    expect(await adapter.pollInbound({ ...mailbox, orgId: "different-org" })).toEqual([]);
  });

  it("refuses live send and ingest by default even with a transport", async () => {
    const transport = { send: vi.fn(), pollInbound: vi.fn() };
    const live = { ...mailbox, provider: "live_gated", liveSendEnabled: true } as const;
    const adapter = new LiveGatedMailAdapter({ enabled: false, transport });
    expect(await adapter.send({ ...request, mailbox: live })).toMatchObject({ status: "failed" });
    await expect(adapter.pollInbound(live)).rejects.toThrow("Live mail is disabled");
    expect(transport.send).not.toHaveBeenCalled();
    expect(transport.pollInbound).not.toHaveBeenCalled();
  });

  it("returns only an oversize indicator for over-limit parts, leaving exact-limit parts intact", async () => {
    const adapter = new SyntheticMailAdapter();
    const limit = 10 * 1024 * 1024;
    const attachment = { filename: "quote.pdf", contentType: "application/pdf" };
    adapter.pushInbound(mailbox, { ...inbound, attachments: [{ ...attachment, bytes: Buffer.alloc(limit + 1) }] });
    adapter.pushInbound(mailbox, {
      ...inbound, providerMessageId: "at-limit", attachments: [{ ...attachment, bytes: Buffer.alloc(limit) }],
    });
    const [oversized, atLimit] = await adapter.pollInbound(mailbox);
    expect(oversized?.oversizedAttachmentBytes).toBe(limit + 1);
    expect(oversized?.attachments).toBeUndefined();
    expect(atLimit?.oversizedAttachmentBytes).toBeUndefined();
    expect(atLimit?.attachments?.[0]?.bytes.length).toBe(limit);
  });

  it("classifies only current reply content; a bounce requires the adapter envelope", () => {
    expect(classifyReply(inbound)).toBe("needs_review");
    expect(classifyReply({ ...inbound, bodyText: "Can you clarify the scope?\n> Total: $400" })).toBe("needs_review");
    expect(classifyReply({ ...inbound, bodyText: "No bid on this one." })).toBe("no_bid");
    expect(classifyReply({ ...inbound, bodyText: "Unable to quote the 4/0 aluminum feeder." })).toBe("needs_review");
    expect(classifyReply({ ...inbound, bodyText: "Unable to quote the 4/0 aluminum feeder; pricing for everything else is attached.",
      attachments: [{ filename: "q.pdf", contentType: "application/pdf", bytes: Buffer.from("%PDF-1.7 x") }],
    })).toBe("quote_received");
    expect(classifyReply({ ...inbound, bodyText: "Total: USD 400" })).toBe("quote_received");
    expect(classifyReply({ ...inbound, subject: "Undeliverable" })).toBe("needs_review");
    expect(classifyReply({ ...inbound, envelopeKind: "bounce" })).toBe("bounce");
  });

  it.each([
    "No bid, thanks.",
    "No bid. Thanks, Mike",
    "Unable to quote this one, sorry.",
    "We decline to bid on this project.",
    "We will not be bidding this job.",
  ])("recognizes a whole-RFQ decline: %s", (bodyText) => {
    expect(classifyReply({ ...inbound, bodyText, attachments: [] })).toBe("no_bid");
  });

  it("prefers quote evidence over decline language", () => {
    const bodyText = "Unable to quote the 4/0 aluminum feeder; pricing for everything else is attached.";
    expect(classifyReply({ ...inbound, bodyText, attachments: [
      { filename: "q.pdf", contentType: "application/pdf", bytes: Buffer.from("%PDF-1.7 x") },
    ] })).toBe("quote_received");
    expect(classifyReply({ ...inbound, bodyText: "No bid. Thanks, Mike\nTotal: USD 400" })).toBe("quote_received");
    expect(classifyReply({ ...inbound, bodyText: "No bid. Thanks, Mike\nPricing for everything else is attached." }))
      .toBe("needs_review");
  });
});
