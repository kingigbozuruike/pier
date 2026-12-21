import { createHash } from "node:crypto";
import type { Db } from "../db/pool";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import type { ListedParts } from "./gmail-readonly-pilot";
import type { GmailHeaderPage } from "../mail/gmail-readonly";
import { admissionHeaders, classifyGmailMetadata, type AdmissionPolicy } from "./gmail-admission";
import { gmailAuthentication } from "./gmail-authentication";
import type { LiveContext } from "./gmail-live-test";

/**
 * The admitted mailbox: one row per message a check recorded, and the read that turns a row's handle
 * back into the provider message it names. Nothing here takes a message id from a person — the handle
 * is the digest of the provider id, and the id is resolved inside the server.
 *
 * Everything this module writes expires on its own and stays under the pilot retention lease. The body
 * and the attachment bytes are never copied here — a row carries the sender, subject, arrival time and
 * the declared attachment parts, and the body is read from the expiring pilot store when it is needed.
 */
/**
 * How long a recorded row stays on the screen. A reply is a notification about mail the operator keeps
 * elsewhere, so a day is enough. A project message is the one thing Pier has not decided yet: it stays
 * reachable as long as the retained copy it points at does, so a message that arrives while nobody is
 * looking is still there to approve tomorrow, and the row never outlives the copy a read needs.
 */
const replyCandidateMinutes = 24 * 60;
const projectCandidateMinutes = 168 * 60;

export type LiveInboxKind = "project_message" | "inquiry_reply";

const scope = (ctx: { binding: { orgId: string; bindingId: string } }) =>
  [ctx.binding.orgId, ctx.binding.bindingId] as const;

/**
 * The mailbox's owner. The pilot store already limits a mailbox to the operator who connected it, and
 * the inbox rows are that mailbox's mail metadata, so every read here is scoped the same way: another
 * admin in the tenant sees an empty inbox, not somebody else's correspondence.
 */
export interface InboxScope {
  db: Db;
  binding: { orgId: string; bindingId: string };
  ownerUserId: string;
}

export const inboxScope = (ctx: LiveContext): InboxScope =>
  ({ db: ctx.db, binding: ctx.binding, ownerUserId: ctx.operator.userId });

/** The rows this owner may read: their own mailbox's, resolved through the vault's account row. */
const ownerJoin = (offset: number) =>
  `join gc_gmail_readonly_accounts a on (a.org_id,a.binding_id) = (i.org_id,i.binding_id) and a.user_id = $${offset}`;

/**
 * One row per message the page admitted, written inside the poll's transaction. A message whose From
 * header cannot be parsed is still listed — it is exactly the kind of mail the operator should see —
 * with the reason admission gave rather than an empty required column that would fail the page.
 */
export async function recordInboxPage(db: Db, ctx: { binding: { orgId: string; bindingId: string };
  ownerUserId: string }, page: GmailHeaderPage, parts: Map<string, ListedParts>, policy: AdmissionPolicy) {
  return recordPage(db, { db, binding: ctx.binding, ownerUserId: ctx.ownerUserId }, page, parts, policy);
}

async function recordPage(db: Db, ctx: InboxScope, page: GmailHeaderPage,
  parts: Map<string, ListedParts>, policy: AdmissionPolicy) {
  for (const message of page) {
    const headers = admissionHeaders(message);
    const decision = classifyGmailMetadata(message, headers, policy);
    if (decision.tier === "exclude") continue;
    const known = decision.tier === "known" ? await inquiryFor(ctx, message.threadId) : null;
    // A known reply is only a reply where the thread it answers is still on this project.
    if (decision.tier === "known" && !known) continue;
    const listed = parts.get(message.messageId) ?? { listed: false, files: [] as ListedParts["files"] };
    await db.query(
      `insert into gc_gmail_live_inbox_items
         (org_id, binding_id, message_key, provider_message_id, thread_id, kind, disposition, reason, sender,
          subject, received_at, attachments, attachment_declared, parts_listed, inquiry_id, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,
         now() + ($16 || ' minutes')::interval)
       on conflict do nothing`,
      [...scope(ctx), gmailPilotMessageKey(message.messageId), message.messageId, message.threadId,
        decision.tier === "known" ? "inquiry_reply" : "project_message", decision.tier, decision.reason,
        fromLine(headers.from), headers.subject.slice(0, 512), message.receivedAt ?? null,
        JSON.stringify(listed.files.map((file) => ({ filename: file.filename.slice(0, 200),
          mimeType: file.mimeType.slice(0, 100), sizeBytes: file.size }))),
        listed.files.length, listed.listed, known?.id ?? null,
        String(decision.tier === "known" ? replyCandidateMinutes : projectCandidateMinutes)],
    );
  }
}

/** The senders a card shows; a From header that cannot be parsed says so instead of being blank. */
function fromLine(from: string) {
  const address = from.trim().toLowerCase();
  return /^[^\s<>,;@]+@[^\s<>,;@]+$/.test(address) ? address.slice(0, 320) : "(a sender Pier could not read)".slice(0, 320);
}

async function inquiryFor(ctx: InboxScope, threadId: string) {
  const { rows } = await ctx.db.query<{ id: string }>(
    `select id from gc_gmail_test_inquiries
      where (org_id,binding_id,provider_thread_id) = ($1,$2,$3) and status = 'provider_accepted'
        and expires_at > clock_timestamp()`,
    [...scope(ctx), threadId],
  );
  return rows[0] ?? null;
}

export async function resolveInboxItem(ctx: InboxScope, ref: string) {
  if (!/^[0-9a-f]{64}$/.test(ref)) throw new Error("That inbox row is not one this mailbox admitted.");
  const { rows } = await ctx.db.query<{ provider_message_id: string; kind: LiveInboxKind; inquiry_id: string | null;
    thread_id: string; disposition: string; reason: string; sender: string; subject: string }>(
    `select i.provider_message_id, i.kind, i.inquiry_id, i.thread_id, i.disposition, i.reason, i.sender, i.subject
       from gc_gmail_live_inbox_items i ${ownerJoin(4)}
      where (i.org_id,i.binding_id,i.message_key) = ($1,$2,$3) and i.expires_at > clock_timestamp()`,
    [...scope(ctx), ref, ctx.ownerUserId],
  );
  const row = rows[0];
  if (!row) throw new Error("That inbox row has expired. Check the mailbox again to see what is still there.");
  return row;
}

/** The Gmail authentication result for a message, for the reply review's sender evidence. */
export async function inboxAuthentication(ctx: LiveContext, messageId: string) {
  return ctx.pilot.liveTest(async (connector) => {
    const selected = await connector.inspectTestMessage(ctx.operator, messageId, ctx.ready);
    const header = (name: string) =>
      selected.headers.find((item) => item.name.toLowerCase() === name)?.value.trim() ?? "";
    return { authentication: gmailAuthentication(header("authentication-results")),
      receivedAt: selected.receivedAt ?? null, threadId: selected.threadId,
      // What this message answers, so a reply to a follow-up is recorded against that follow-up and not
      // against the inquiry that already has its own reply.
      inReplyTo: header("in-reply-to") };
  });
}

/**
 * The row a reply answers: the inquiry itself, or a follow-up Pier sent into the same thread. Matching
 * the reply's `In-Reply-To` against the follow-ups' own RFC ids is what keeps the second reply in a
 * thread from being filed against a request that is already answered.
 */
export async function replyTargetFor(ctx: LiveContext, inquiryId: string, inReplyTo: string) {
  const { rows } = await ctx.db.query<{ id: string; rfc_message_id: string }>(
    `select id, rfc_message_id from gc_gmail_test_followups
      where (org_id,binding_id,inquiry_id) = ($1,$2,$3) and status = 'provider_accepted'
        and rfc_message_id is not null
      order by created_at desc`,
    [...scope(ctx), inquiryId],
  );
  const match = rows.find((row) => row.rfc_message_id === inReplyTo);
  return match ? { target: "followup" as const, refId: match.id } : { target: "inquiry" as const, refId: inquiryId };
}

/**
 * The reply's own Message-ID header: exactly one, or the reply is not attributable from the message.
 * Read from the message itself, never typed by anybody.
 */
export function singleMessageId(values: string[]) {
  const one = values.filter((value) => value.trim() !== "");
  if (one.length !== 1 || !/^<[^<>\s]{1,500}>$/.test(one[0]!.trim())) {
    throw new Error("Reply quarantined: counterpart_unattested");
  }
  return one[0]!.trim();
}

/** The digest of a provider id, as the inbox stores it. Exported for the tests that seed a row. */
export const inboxRef = (messageId: string) => createHash("sha256").update(messageId).digest("hex");
