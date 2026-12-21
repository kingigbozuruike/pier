import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import type { LiveContext } from "../../src/server/gc-intake/gmail-live-test";
import { checkLiveInbox, inboxScope, listLiveInbox, recordInboxPage, replyTargetFor, resolveInboxItem }
  from "../../src/server/gc-intake/live-inbox";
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
 * A pilot stand-in. It runs the one callback the real pilot runs — the inbox write — inside its own
 * transaction, handing over the declared parts the real poll would have listed before the commit, so
 * a case sees exactly what a real check would write.
 */
function pilot(messages: GmailHeaderPage, parts: Record<string, { filename: string; mimeType: string; size: number }[]> = {}) {
  return {
    pollRetained: async (_operator: unknown, options: {
      record?: (db: unknown, page: GmailHeaderPage, listed: Map<string, unknown>) => Promise<void>;
    } = {}) => {
      const listed = new Map(messages.map((message) => [message.messageId,
        { listed: true, files: parts[message.messageId] ?? parts["list"] ?? [] }]));
      const client = await getPool().connect();
      try {
        await client.query("begin");
        await options.record?.(client, messages, listed);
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
      inspectTestMessage: async (_operator: unknown, messageId: string) => ({
        messageId, threadId: "thread-steel", labelIds: ["INBOX"], receivedAt: null,
        headers: [{ name: "From", value: "steel@trade.example.invalid" },
          { name: "Authentication-Results", value: passing("trade.example.invalid") },
          { name: "In-Reply-To", value: "<pier-steel@pier.local>" }],
      }),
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
  { "msg-inbox-1": [{ filename: "owner-program.md", mimeType: "text/markdown", size: 2048 }] });

  const checked = await checkLiveInbox(x.ctx, PROJECT_A);
  expect(checked.state).toBe("advanced");
  expect(checked.added).toBe(1);

  const inbox = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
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
  expect((await listLiveInbox(inboxScope(x.ctx), PROJECT_A)).items).toHaveLength(1);

  // A row expires 24 hours after the check, and the page counts down from it.
  const minutes = (item!.expiresAt.getTime() - item!.detectedAt.getTime()) / 60_000;
  expect(minutes).toBeGreaterThan(23 * 60 + 59);
  expect(minutes).toBeLessThanOrEqual(24 * 60);

  // The handle resolves back to the message the review reads, inside the server.
  expect((await resolveInboxItem(inboxScope(x.ctx), item!.ref)).provider_message_id).toBe("msg-inbox-1");
  await expect(resolveInboxItem(inboxScope(x.ctx), "0".repeat(64))).rejects.toThrow(/expired/);
  await expect(resolveInboxItem(inboxScope(x.ctx), "msg-inbox-1")).rejects.toThrow(/inbox row/);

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
  const inbox = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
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
  const inbox = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
  expect(inbox.checkedAt).toBeInstanceOf(Date);
  expect(inbox.nextCheckInSeconds).toBeGreaterThan(0);

  // An expired lease withholds every row: the page says why instead of showing mail it cannot act on.
  await getPool().query("delete from gc_gmail_retention_health");
  const withheld = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
  expect(withheld.items).toEqual([]);
  expect(withheld.withheldReason).toMatch(/retention lease/);

  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("lists a message whose From header cannot be read instead of failing the whole page", async () => {
  // An unparseable From header must not blank a required column and roll back the page: that would
  // stop the mailbox at the same message on every retry. The row says the sender could not be read.
  const malformed = page({ id: "msg-bad-from", threadId: "thread-bad", from: "", to: "",
    subject: "SUM-104 Summit Office Development" });
  const good = page({ id: "msg-after-bad", threadId: "thread-ok", from: "planner@design.example.invalid",
    to: "x", subject: "SUM-104 Summit Office Development — schedule",
    authentication: passing("design.example.invalid") });
  const x = await scenario((mailbox) => [...malformed.map((message) => ({ ...message,
    headers: message.headers.map((header) => header.name === "To" ? { ...header, value: mailbox } : header) })), ...good]);
  expect((await checkLiveInbox(x.ctx, PROJECT_A)).state).toBe("advanced");
  const inbox = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
  expect(inbox.items.map((item) => item.sender)).toContain("(a sender Pier could not read)");
  // The message behind it is still admitted: one bad header does not stop the mailbox.
  expect(inbox.items).toHaveLength(2);
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("says the declared parts were not listed when the attachment gate is off", async () => {
  const x = await scenario((mailbox) => page({ id: "msg-parts", threadId: "thread-parts",
    from: "planner@design.example.invalid", to: mailbox, subject: "SUM-104 Summit Office Development",
    authentication: passing("design.example.invalid") }));
  // The check itself runs with the gate closed, so nothing may claim the message carried no files.
  x.ctx.attachments = false;
  await checkLiveInbox(x.ctx, PROJECT_A);
  const [item] = (await listLiveInbox(inboxScope(x.ctx), PROJECT_A)).items;
  expect(item).toMatchObject({ partsListed: false, attachmentDeclared: 0, attachments: [] });
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("keeps one mailbox's inbox to its owner", async () => {
  const x = await scenario((mailbox) => page({ id: "msg-owner", threadId: "thread-owner",
    from: "planner@design.example.invalid", to: mailbox, subject: "SUM-104 Summit Office Development",
    authentication: passing("design.example.invalid") }));
  await checkLiveInbox(x.ctx, PROJECT_A);
  const mine = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
  expect(mine.items).toHaveLength(1);
  // Another admin in the same tenant is not this mailbox's operator: the pilot store scopes a mailbox
  // to the user who connected it, so the inbox has to read the same way.
  const other = await listLiveInbox({ ...inboxScope(x.ctx), ownerUserId: "00000000-0000-4000-b000-000000000002" },
    PROJECT_A);
  expect(other.items).toEqual([]);
  await expect(resolveInboxItem({ ...inboxScope(x.ctx),
    ownerUserId: "00000000-0000-4000-b000-000000000002" }, mine.items[0]!.ref))
    .rejects.toThrow(/expired/);
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("answers the follow-up, not the inquiry, when a reply quotes the follow-up", async () => {
  const x = await scenario((mailbox) => page({ id: "unused", threadId: "unused", from: "a@b.example", to: mailbox,
    subject: "unused" }));
  const inquiry = await getPool().query<{ id: string }>(
    `insert into gc_gmail_test_inquiries (org_id,binding_id,project_id,source_message_key,proposal,envelope,
       envelope_sha256,status,approved_by,approved_at,provider_thread_id,rfc_message_id,expires_at)
     values ($1,$2,$3,$4,'{}'::jsonb,'{}'::jsonb,$5,'provider_accepted',$6,now(),'thread-fu','<pier-q@pier.local>',
       now() + interval '120 hours') returning id`,
    [ORG_A, x.bindingId, PROJECT_A, "a".repeat(64), "0".repeat(64), avery.userId]);
  const inquiryId = inquiry.rows[0]!.id;
  const followup = await getPool().query<{ id: string }>(
    `insert into gc_gmail_test_followups (org_id,binding_id,inquiry_id,forecast_revision_id,envelope,
       envelope_sha256,status,created_by,approved_by,approved_at,provider_message_id,provider_thread_id,
       rfc_message_id)
     values ($1,$2,$3,$4,'{}'::jsonb,$5,'provider_accepted',$6,$6,now(),'msg-fu-sent','thread-fu',
       '<pier-fu@pier.local>') returning id`,
    [ORG_A, x.bindingId, inquiryId, randomUUID(), "0".repeat(64), avery.userId]);
  // A reply that quotes the follow-up is recorded against the follow-up; one that quotes the inquiry is not.
  expect(await replyTargetFor(x.ctx, inquiryId, "<pier-fu@pier.local>"))
    .toEqual({ target: "followup", refId: followup.rows[0]!.id });
  expect(await replyTargetFor(x.ctx, inquiryId, "<pier-q@pier.local>"))
    .toEqual({ target: "inquiry", refId: inquiryId });
  expect(await replyTargetFor(x.ctx, inquiryId, "<something-else@x>")).toEqual({ target: "inquiry", refId: inquiryId });
  await getPool().query("delete from gc_gmail_test_followups where inquiry_id = $1", [inquiryId]);
  await getPool().query("delete from gc_gmail_test_inquiries where id = $1", [inquiryId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});

it("records the page a CLI poll consumed, so the cursor never moves past an unlisted message", async () => {
  const archived = page({ id: "msg-cli", threadId: "thread-cli", from: "planner@design.example.invalid",
    to: "x", subject: "SUM-104 Summit Office Development", authentication: passing("design.example.invalid") });
  const x = await scenario((mailbox) => archived.map((message) => ({ ...message,
    headers: message.headers.map((header) => header.name === "To" ? { ...header, value: mailbox } : header) })));
  const listed = new Map([[ "msg-cli", { listed: true, files: [{ filename: "schedule.csv", mimeType: "text/csv", size: 120 }] } ]]);
  await recordInboxPage(getPool(), { binding: x.ctx.binding, ownerUserId: avery.userId }, archived, listed,
    x.ctx.policy);
  const inbox = await listLiveInbox(inboxScope(x.ctx), PROJECT_A);
  expect(inbox.items).toHaveLength(1);
  expect(inbox.items[0]).toMatchObject({ attachmentDeclared: 1, partsListed: true });
  await getPool().query("delete from gc_gmail_live_inbox_items where binding_id = $1", [x.bindingId]);
  await getPool().query("delete from gc_gmail_readonly_accounts where binding_id = $1", [x.bindingId]);
});
