import { createHash } from "node:crypto";
import type { Db } from "../db/pool";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import type { ListedParts } from "./gmail-readonly-pilot";
import type { GmailHeaderPage } from "../mail/gmail-readonly";
import { admissionHeaders, classifyGmailMetadata, type AdmissionPolicy } from "./gmail-admission";
import { gmailAuthentication } from "./gmail-authentication";
import { liveKnownThreads } from "./gmail-live-followup";
import type { LiveContext } from "./gmail-live-test";

/**
 * The project inbox: one supervised metadata poll of the connected mailbox, and the messages that poll
 * admitted, listed as the operator's own work queue. The mailbox is checked by Pier itself, so nothing
 * here takes a message id from a person: a row's handle is the digest of the provider id, and the
 * provider id is resolved inside the server when the operator reviews that row.
 *
 * Everything this module writes expires on its own and stays under the pilot retention lease. The body
 * and the attachment bytes are never copied here — a row carries the sender, subject, arrival time and
 * the declared attachment parts, and the body is read from the expiring pilot store at review time.
 */
const candidateMinutes = 24 * 60;
const minimumCheckSeconds = 20;

export type LiveInboxKind = "project_message" | "inquiry_reply";

export interface LiveInboxAttachmentView {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface LiveInboxItemView {
  /** The digest handle the page carries; never the provider message id. */
  ref: string;
  kind: LiveInboxKind;
  disposition: "candidate" | "ambiguous" | "known";
  /** Why admission placed this message here, in the operator's words. */
  reason: string;
  sender: string;
  subject: string;
  receivedAt: Date | null;
  attachments: LiveInboxAttachmentView[];
  attachmentDeclared: number;
  /** False when the check could not list the declared parts; the card says so instead of implying none. */
  partsListed: boolean;
  /** The inquiry a detected reply answers, with the counterpart it was sent to. */
  reply: { inquiryId: string; packageCode: string; scope: string | null; to: string } | null;
  /** The intake already recorded for this message, when one exists. */
  intake: { id: string; decision: "create" | "link" | "reject" | null; projectId: string | null } | null;
  detectedAt: Date;
  expiresAt: Date;
}

export interface LiveInboxView {
  items: LiveInboxItemView[];
  /** When this mailbox was last checked from this project, if it ever was. */
  checkedAt: Date | null;
  /** Seconds left before another check will call the provider; zero means a check may run now. */
  nextCheckInSeconds: number;
  /** The message id pointers are gone but the mailbox is still polled: the page says so instead of guessing. */
  withheldReason: string | null;
}

interface InboxRow {
  message_key: string;
  kind: LiveInboxKind;
  disposition: "candidate" | "ambiguous" | "known";
  reason: string;
  sender: string;
  subject: string;
  received_at: Date | null;
  attachments: LiveInboxAttachmentView[];
  attachment_declared: number;
  parts_listed: boolean;
  inquiry_id: string | null;
  detected_at: Date;
  expires_at: Date;
  intake_id: string | null;
  decision: "create" | "link" | "reject" | null;
  intake_project_id: string | null;
  package_code: string | null;
  package_scope: string | null;
  counterpart: string | null;
}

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
 * The admission policy the inbox poll uses: the workspace's own project signal, plus the inquiry
 * threads Pier has already sent on. A reply on one of those threads is admitted as a known reply and
 * listed under the inquiry it answers; everything else is a project candidate for the operator.
 */
async function inboxPolicy(ctx: LiveContext): Promise<AdmissionPolicy> {
  const knownThreads = await liveKnownThreads(ctx.db, ctx.binding.orgId, ctx.binding.bindingId);
  return { ...ctx.policy, knownThreads };
}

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
         now() + interval '${candidateMinutes} minutes')
       on conflict do nothing`,
      [...scope(ctx), gmailPilotMessageKey(message.messageId), message.messageId, message.threadId,
        decision.tier === "known" ? "inquiry_reply" : "project_message", decision.tier, decision.reason,
        senderLabel(headers.from), headers.subject.slice(0, 512), message.receivedAt ?? null,
        JSON.stringify(listed.files.map((file) => ({ filename: file.filename.slice(0, 200),
          mimeType: file.mimeType.slice(0, 100), sizeBytes: file.size }))),
        listed.files.length, listed.listed, known?.id ?? null],
    );
  }
}

/** The senders a card shows; a From header that cannot be parsed says so instead of being blank. */
export function senderLabel(from: string) {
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

export interface CheckInboxResult {
  state: "advanced" | "rebaseline_required" | "cursor_conflict" | "checked_recently";
  /** Rows this check added to the inbox; zero on a quiet mailbox. */
  added: number;
}

/**
 * Check the project's mailbox once. Metadata only: the poll reads the history cursor, each new
 * message's headers, and the attachment parts a message declares (names, types and sizes). No body and
 * no attachment byte is read, and the whole poll runs under the pilot retention lease and the
 * mailbox's single advisory lock. `attachments` decides only whether those declared parts are listed.
 */
export async function checkLiveInbox(ctx: LiveContext, projectId: string): Promise<CheckInboxResult> {
  const recent = await lastCheck(ctx, projectId);
  if (recent && (Date.now() - recent.getTime()) / 1000 < minimumCheckSeconds) return { state: "checked_recently", added: 0 };
  const policy = await inboxPolicy(ctx);
  const before = await countItems(inboxScope(ctx));
  const state = await ctx.pilot.pollRetained(ctx.operator, {
    record: (db, page, parts) => recordPage(db, inboxScope(ctx), page,
      ctx.attachments ? parts : new Map([...parts.keys()].map((key) => [key, { listed: false, files: [] }])), policy),
  });
  await markChecked(ctx, projectId);
  const added = Math.max((await countItems(inboxScope(ctx))) - before, 0);
  return { state, added };
}

async function countItems(ctx: InboxScope) {
  const { rows } = await ctx.db.query<{ n: number }>(
    `select count(*)::int as n from gc_gmail_live_inbox_items i ${ownerJoin(3)}
      where (i.org_id,i.binding_id) = ($1,$2) and i.expires_at > clock_timestamp()`,
    [...scope(ctx), ctx.ownerUserId]);
  return rows[0]?.n ?? 0;
}

async function lastCheck(ctx: { db: Db; binding: { orgId: string; bindingId: string } }, projectId: string) {
  const { rows } = await ctx.db.query<{ checked_at: Date }>(
    `select checked_at from gc_gmail_live_inbox_checks where (org_id,binding_id,project_id) = ($1,$2,$3)`,
    [...scope(ctx), projectId]);
  return rows[0]?.checked_at ?? null;
}

async function markChecked(ctx: { db: Db; binding: { orgId: string; bindingId: string } }, projectId: string) {
  await ctx.db.query(
    `insert into gc_gmail_live_inbox_checks (org_id, binding_id, project_id, checked_at)
     values ($1,$2,$3, now())
     on conflict (org_id,binding_id,project_id) do update set checked_at = excluded.checked_at`,
    [...scope(ctx), projectId]);
}

/**
 * The inbox as the page lists it: every admitted message still inside its window, newest first, with
 * the intake already recorded for it and the inquiry a detected reply answers.
 */
export async function listLiveInbox(ctx: InboxScope, projectId: string): Promise<LiveInboxView> {
  const checkedAt = await lastCheck(ctx, projectId);
  const nextCheckInSeconds = checkedAt
    ? Math.max(0, Math.ceil(minimumCheckSeconds - (Date.now() - checkedAt.getTime()) / 1000)) : 0;
  const healthy = await requireGmailRetentionHealthy(ctx.db).then(() => true).catch(() => false);
  if (!healthy) {
    return { items: [], checkedAt, nextCheckInSeconds, withheldReason:
      "The mailbox rows are withheld until the pilot retention lease is healthy again." };
  }
  const { rows } = await ctx.db.query<InboxRow>(
    `select i.message_key, i.kind, i.disposition, i.reason, i.sender, i.subject, i.received_at,
            i.attachments, i.attachment_declared, i.parts_listed, i.inquiry_id, i.detected_at, i.expires_at,
            x.id as intake_id, x.decision, x.project_id as intake_project_id,
            q.package_code, q.envelope->>'to' as counterpart, q.envelope->'package'->>'scope' as package_scope
       from gc_gmail_live_inbox_items i
       join gc_gmail_readonly_accounts a on (a.org_id,a.binding_id) = (i.org_id,i.binding_id) and a.user_id = $3
       left join gc_gmail_live_intakes x
         on (x.org_id,x.binding_id,x.source_message_key) = (i.org_id,i.binding_id,i.message_key)
       left join gc_gmail_test_inquiries q on q.id = i.inquiry_id
      where (i.org_id,i.binding_id) = ($1,$2) and i.expires_at > clock_timestamp()
      order by i.received_at desc nulls last, i.detected_at desc
      limit 50`,
    [...scope(ctx), ctx.ownerUserId],
  );
  return { items: rows.map((row) => ({
    ref: row.message_key, kind: row.kind, disposition: row.disposition, reason: row.reason,
    sender: row.sender, subject: row.subject, receivedAt: row.received_at,
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    attachmentDeclared: row.attachment_declared, partsListed: row.parts_listed,
    reply: row.inquiry_id ? { inquiryId: row.inquiry_id, packageCode: row.package_code ?? "package",
      scope: row.package_scope, to: row.counterpart ?? "" } : null,
    intake: row.intake_id ? { id: row.intake_id, decision: row.decision, projectId: row.intake_project_id } : null,
    detectedAt: row.detected_at, expiresAt: row.expires_at,
  })), checkedAt, nextCheckInSeconds, withheldReason: null };
}

/**
 * Resolve a row's handle to the provider id the review reads. The handle is the only identifier the
 * page carries, so a request cannot name a message the mailbox never admitted into this inbox.
 */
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

/** The digest of a provider id, as the inbox stores it. Exported for the tests that seed a row. */
export const inboxRef = (messageId: string) => createHash("sha256").update(messageId).digest("hex");
