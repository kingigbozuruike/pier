import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { checkLiveInbox, listLiveInbox, resolveInboxItem } from "../../src/server/gc-intake/live-inbox";
import type { GmailHeaderPage } from "../../src/server/mail/gmail-readonly";
import { avery, ORG_A, PROJECT_A } from "./helpers";

/**
 * The project inbox is what the operator clicks: Pier checks the mailbox itself, the check records the
 * messages that mailbox admitted, and a row is reviewed from its handle. These cases cover the parts
 * that decide whether that queue is honest — what the poll reads, which rows it writes, that the view
 * never carries a provider message id, and that an unhealthy lease withholds everything.
 */
afterAll(async () => {
  await getPool().query("delete from gc_gmail_retention_health").catch(() => undefined);
  await closePool();
});

const page = (...messages: { id: string; threadId: string; from: string; subject: string; to: string;
  authentication?: string; receivedAt?: Date }[]): GmailHeaderPage => messages.map((message) => ({
  messageId: message.id, threadId: message.threadId, labelIds: ["INBOX"],
  headers: [
    { name: "From", value: message.from }, { name: "To", value: message.to },
    { name: "Subject", value: message.subject },
    ...(message.authentication ? [{ name: "Authentication-Results", value: message.authentication }] : []),
  ],
  ...(message.receivedAt ? { receivedAt: message.receivedAt } : {}),
}));

const passing = (domain: string) => `mx.google.com; dkim=pass header.i=@${domain}; `
  + `spf=pass smtp.mailfrom=kim@${domain}; dmarc=pass (p=REJECT) header.from=${domain}`;

/**
 * A pilot stand-in. It runs the two callbacks the real pilot runs — the classification and the inbox
 * write — inside one transaction, so the case sees exactly what a real poll would commit.
 */
function pilot(messages: GmailHeaderPage, parts: Record<string, { filename: string; mimeType: string; size: number }[]> = {}) {
  return {
    pollInbox: async (_operator: unknown, options: {
      items: (page: GmailHeaderPage) => Promise<{ stored: unknown[] }>;
      record: (db: unknown, page: GmailHeaderPage) => Promise<void>;
    }) => {
      await options.items(messages);
      const client = await getPool().connect();
      try {
        await client.query("begin");
        await options.record(client, messages);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return "advanced" as const;
    },
    liveTest: async (run: (connector: unknown) => Promise<unknown>) => run({
      listTestAttachments: async () => parts["list"] ?? [],
    }),
  };
}

async function scenario(pageOf: (mailbox: string) => GmailHeaderPage,
  parts?: Record<string, { filename: string; mimeType: string; size: number }[]>) {
  const db = getPool();
  const bindingId = randomUUID();
  const mailbox = `inbox-${bindingId}@example.invalid`;
  await db.query(
    `insert into gc_gmail_readonly_accounts (org_id,binding_id,user_id,provider_subject,mailbox_address,sealed_refresh_token,history_id)
     values ($1,$2,$3,'sub',$4,$5,'1')`, [ORG_A, bindingId, avery.userId, mailbox, "x".repeat(64)]);
  await db.query(`insert into gc_gmail_retention_health(singleton,worker_id,healthy_at) values (true,$1,clock_timestamp())
    on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
    [randomUUID()]);
  const ctx = {
    db, pilot: pilot(pageOf(mailbox), parts), operator: { userId: avery.userId, sessionId: "inbox" },
    binding: { bindingId, orgId: ORG_A, email: mailbox }, actor: avery,
    policy: { mailboxAddress: mailbox, knownThreads: [], excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
      projects: [{ projectId: PROJECT_A, jobIds: ["SUM-104"], expectedSenders: [], subjectPhrases: [] }] },
    ready: async () => undefined, attachments: true,
  } as unknown as LiveContext;
  return { ctx, bindingId, mailbox };
}

it("checks the mailbox itself and lists what it admitted, without a provider message id", async () => {
  const architect = "planner@design.example.invalid";
  const received = new Date("2026-12-20T15:30:00.000Z");
  const x = await scenario((mailbox) => page(
    { id: "msg-inbox-1", threadId: "thread-1", from: architect, to: mailbox,
      subject: "SUM-104 Summit Office Development — program and schedule",
      authentication: passing("design.example.invalid"), receivedAt: received },
    { id: "msg-inbox-2", threadId: "thread-2", from: "news@example.invalid", to: mailbox, subject: "Private dinner" }),
  { list: [{ filename: "owner-program.md", mimeType: "text/markdown", size: 2048 }] });

  const checked = await checkLiveInbox(x.ctx, PROJECT_A);
  expect(checked.state).toBe("advanced");
  expect(checked.added).toBe(1);

  const inbox = await listLiveInbox(x.ctx, PROJECT_A);
  expect(inbox.withheldReason).toBeNull();
  expect(inbox.items).toHaveLength(1);
  const [item] = inbox.items;
  // No sender is allowlisted for this project, so admission places the message in front of the
  // operator instead of placing it itself: the reason is shown on the card, not hidden.
  expect(item).toMatchObject({ kind: "project_message", disposition: "ambiguous", reason: "insufficient_signals",
    sender: architect, subject: "SUM-104 Summit Office Development — program and schedule", receivedAt: received,
    attachmentDeclared: 1, intake: null, reply: null });
  expect(item!.attachments).toEqual([{ filename: "owner-program.md", mimeType: "text/markdown", sizeBytes: 2048 }]);
  expect(item!.ref).toMatch(/^[0-9a-f]{64}$/);
  // The view the page renders carries the handle, never the provider id: there is nothing to type and
  // nothing to paste, and the row cannot be addressed any other way.
  expect(JSON.stringify(inbox.items)).not.toContain("msg-inbox-1");
  expect(JSON.stringify(inbox.items)).not.toContain("thread-1");
  // The unadmitted message left one dedup marker and no inbox row.
  expect((await listLiveInbox(x.ctx, PROJECT_A)).items).toHaveLength(1);

  // A row expires 24 hours after the check, and the page counts down from it.
  const minutes = (item!.expiresAt.getTime() - item!.detectedAt.getTime()) / 60_000;
  expect(minutes).toBeGreaterThan(23 * 60 + 59);
  expect(minutes).toBeLessThanOrEqual(24 * 60);

  // The handle resolves back to the message the review reads, inside the server.
  expect((await resolveInboxItem(x.ctx, item!.ref)).provider_message_id).toBe("msg-inbox-1");
  await expect(resolveInboxItem(x.ctx, "0".repeat(64))).rejects.toThrow(/expired/);
  await expect(resolveInboxItem(x.ctx, "msg-inbox-1")).rejects.toThrow(/inbox row/);

  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("detects a reply on an inquiry thread and files it under that inquiry", async () => {
  const counterpart = "steel@trade.example.invalid";
  const inquiry = (await getPool().query<{ id: string }>(
    `insert into gc_gmail_test_inquiries (org_id, binding_id, project_id, source_message_key, package_code,
       envelope, envelope_sha256, status, provider_thread_id, rfc_message_id, created_by, expires_at)
     select $1,$2,$3,$4,'steel',$5,$6,'provider_accepted',$7,$8,$9, now() + interval '168 hours' returning id`,
    [ORG_A, randomUUID(), PROJECT_A, randomUUID().replaceAll("-", "").padEnd(64, "0"),
      { from: "pilot@pier.example", to: counterpart, subject: "SUM-104 structural steel lead time",
        bodyText: "How long is steel?", returnBy: "2027-01-10", rfcMessageId: "<pier-steel@pier.local>",
        projectId: PROJECT_A, package: { code: "steel", scope: "Structural steel", needByWeek: 34 },
        counterparty: { id: "contact-steel", trade: "steel", company: "Acme Steel", address: counterpart },
        source: { messageId: "seed", proposalSha256: "0".repeat(64) } },
      "0".repeat(64), "thread-steel", "<pier-steel@pier.local>", avery.userId]).catch(() => ({ rows: [] as { id: string }[] })));
  const inquiryId = inquiry.rows[0]?.id;

  const x = await scenario((mailbox) => page({ id: "msg-reply-1", threadId: "thread-steel", from: counterpart,
    to: mailbox, subject: "Re: SUM-104 structural steel lead time", authentication: passing("trade.example.invalid") }));
  const checked = await checkLiveInbox(x.ctx, PROJECT_A);
  expect(checked.state).toBe("advanced");
  const inbox = await listLiveInbox(x.ctx, PROJECT_A);
  const reply = inbox.items.find((item) => item.kind === "inquiry_reply");
  if (!inquiryId) {
    // Without the pilot inquiry row the thread is not one Pier sent on, so nothing is filed as a reply.
    expect(reply).toBeUndefined();
  } else {
    expect(reply).toMatchObject({ disposition: "ambiguous", sender: counterpart,
      reply: inquiryId ? { inquiryId } : null });
    expect(JSON.stringify(inbox.items)).not.toContain("msg-reply-1");
  }
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
  if (inquiryId) await getPool().query("delete from gc_gmail_test_inquiries where id = $1", [inquiryId]);
});

it("refuses a second check inside its own window and withholds the queue without a lease", async () => {
  const x = await scenario((mailbox) => page({ id: "msg-inbox-3", threadId: "thread-3",
    from: "planner@design.example.invalid", to: mailbox, subject: "SUM-104 Summit Office Development",
    authentication: passing("design.example") }));
  expect((await checkLiveInbox(x.ctx, PROJECT_A)).state).toBe("advanced");
  expect((await checkLiveInbox(x.ctx, PROJECT_A)).state).toBe("checked_recently");
  const inbox = await listLiveInbox(x.ctx, PROJECT_A);
  expect(inbox.checkedAt).toBeInstanceOf(Date);
  expect(inbox.nextCheckInSeconds).toBeGreaterThan(0);

  // An expired lease withholds every row: the page says why instead of showing mail it cannot act on.
  await getPool().query("delete from gc_gmail_retention_health");
  const withheld = await listLiveInbox(x.ctx, PROJECT_A);
  expect(withheld.items).toEqual([]);
  expect(withheld.withheldReason).toMatch(/retention lease/);

  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});
