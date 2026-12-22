import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { inboxScope, recordInboxPage, type InboxScope } from "../gc-intake/live-inbox";
import { isMailboxBusy } from "../gc-intake/mailbox-busy";
import { mailboxNeedsAPerson } from "./failure";
import { liveKnownThreads } from "../gc-intake/gmail-live-followup";
import type { AdmissionPolicy } from "../gc-intake/gmail-admission";

/**
 * The one place the pilot looks at the mailbox.
 *
 * The connected mailbox carries a single history cursor and a message that was excluded is dropped for
 * good, so there is exactly one check for the whole binding: not one per project, not one per tab and
 * not one per screen. Everything the pilot knows about the inbox arrives through `checkPilotMailbox`.
 *
 * A check reads metadata only — sender, subject, arrival time and the attachment parts a message
 * declares. The body is read later, once, by the step that interprets it.
 */
const minimumCheckSeconds = 20;
export const pilotInboxWindowHours = 168;
/** A mailbox that cannot be reached is not said to be down until it has been failing this long. */
export const pilotTroubleAfterMinutes = 5;

export interface PilotMailboxItem {
  /** The handle the screen carries: a digest of the provider id, never the id itself. */
  ref: string;
  kind: "project_message" | "inquiry_reply";
  disposition: "candidate" | "ambiguous" | "known";
  sender: string;
  subject: string;
  receivedAt: Date | null;
  attachmentCount: number;
  partsListed: boolean;
  /** Whether Pier already recorded what is in this message: a project message as an intake, a reply as an answer. */
  recorded: boolean;
  /** The request this reply answers, when the check matched it to one. */
  inquiryId: string | null;
  /** The decision already recorded for this message, when there is one. */
  decision: "create" | "link" | "reject" | null;
}

export interface PilotMailboxView {
  items: PilotMailboxItem[];
  checkedAt: Date | null;
  nextCheckInSeconds: number;
  /** Set when the pilot store withholds its rows; the screen says so instead of showing an empty inbox. */
  withheldReason: string | null;
  /** The mailbox needs a person, or could not be reached for several minutes: the screen says so. */
  trouble: boolean;
}

interface ItemRow {
  message_key: string;
  kind: PilotMailboxItem["kind"];
  disposition: PilotMailboxItem["disposition"];
  sender: string;
  subject: string;
  received_at: Date | null;
  attachment_count: number;
  parts_listed: boolean;
  intake_id: string | null;
  decision: PilotMailboxItem["decision"];
  inquiry_id: string | null;
  reply_recorded: boolean;
  answer_recorded: boolean;
}

const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

/** The admission policy this check uses: the policy's project signals plus the threads Pier has sent on. */
export async function pilotAdmissionPolicy(ctx: LiveContext): Promise<AdmissionPolicy> {
  return { ...ctx.policy, knownThreads: await liveKnownThreads(ctx.db, ctx.binding.orgId, ctx.binding.bindingId) };
}

export async function pilotCheckTime(ctx: Pick<LiveContext, "db" | "binding">): Promise<Date | null> {
  const { rows } = await ctx.db.query<{ checked_at: Date }>(
    "select checked_at from gc_live_pilot_mailbox_checks where (org_id,binding_id) = ($1,$2)", [...scope(ctx as LiveContext)]);
  return rows[0]?.checked_at ?? null;
}

/**
 * Check the mailbox once. A check inside the minimum interval does nothing, so a reload, a second tab
 * or a fifteen-second poll cannot turn into a stream of provider requests.
 */
export async function checkPilotMailbox(ctx: LiveContext): Promise<{ checked: boolean; added: number }> {
  const checkedAt = await pilotCheckTime(ctx);
  if (checkedAt && (Date.now() - checkedAt.getTime()) / 1000 < minimumCheckSeconds) return { checked: false, added: 0 };
  const before = (await listPilotMailbox(ctx)).items.length;
  const policy = await pilotAdmissionPolicy(ctx);
  let polled: Awaited<ReturnType<typeof ctx.pilot.pollRetained>>;
  try {
    polled = await ctx.pilot.pollRetained(ctx.operator, {
      record: (db, page, parts) => recordInboxPage(db, { binding: ctx.binding, ownerUserId: ctx.operator.userId },
        page, ctx.attachments ? parts : new Map([...parts.keys()].map((key) => [key, { listed: false, files: [] }])),
        policy),
    });
  } catch (error) {
    await recordMailboxTrouble(ctx, error);
    throw error;
  }
  // Gmail no longer accepts the saved place in the mailbox: nothing more will be seen until a person
  // reconnects, so this is not a good check and the screen says so.
  if (polled === "rebaseline_required") {
    await recordMailboxTrouble(ctx, new Error("history expired"), true);
    return { checked: true, added: 0 };
  }
  await ctx.db.query(
    `insert into gc_live_pilot_mailbox_checks (org_id, binding_id, checked_at) values ($1,$2,now())
     on conflict (org_id,binding_id) do update
       set checked_at = excluded.checked_at, trouble_since = null, trouble_needs_person = false`,
    [...scope(ctx)],
  );
  const after = (await listPilotMailbox(ctx)).items.length;
  return { checked: true, added: Math.max(after - before, 0) };
}

/**
 * Remember that the mailbox could not be used, so the screen can say so. A busy mailbox and a lapse in the
 * retention lease are not the mailbox failing and are not recorded; a mailbox only a person can fix is
 * recorded as such, and any other failure counts toward the minutes it has been failing.
 */
export async function recordMailboxTrouble(ctx: LiveContext, error: unknown, needsPerson = mailboxNeedsAPerson(error)): Promise<void> {
  const message = error instanceof Error ? error.message : "";
  if (isMailboxBusy(error) || /retention is not healthy|retention sweep/i.test(message)) return;
  await ctx.db.query(
    `insert into gc_live_pilot_mailbox_checks (org_id, binding_id, trouble_since, trouble_needs_person)
     values ($1,$2,now(),$3)
     on conflict (org_id,binding_id) do update
       set trouble_since = coalesce(gc_live_pilot_mailbox_checks.trouble_since, now()),
           trouble_needs_person = excluded.trouble_needs_person`,
    [...scope(ctx), needsPerson]).catch(() => undefined);
}

/** What the screen lists, newest first, from the rows the checks wrote. */
export async function listPilotMailbox(ctx: LiveContext): Promise<PilotMailboxView> {
  const { rows: clock } = await ctx.db.query<{ checked_at: Date; needs_person: boolean; failing_minutes: number | null }>(
    `select checked_at, trouble_needs_person as needs_person,
            extract(epoch from (clock_timestamp() - trouble_since)) / 60 as failing_minutes
       from gc_live_pilot_mailbox_checks where (org_id,binding_id) = ($1,$2)`, [...scope(ctx)]);
  const checkedAt = clock[0]?.checked_at ?? null;
  // A mailbox that was never connected has no row to keep a trouble on, so it is said from the account itself.
  const { rowCount: connected } = await ctx.db.query(
    "select 1 from gc_gmail_readonly_accounts where (org_id,binding_id) = ($1,$2) and user_id = $3",
    [...scope(ctx), inboxScope(ctx).ownerUserId]);
  const trouble = connected === 0 || (clock[0] !== undefined && (clock[0].needs_person
    || (clock[0].failing_minutes !== null && Number(clock[0].failing_minutes) >= pilotTroubleAfterMinutes)));
  const nextCheckInSeconds = checkedAt
    ? Math.max(0, Math.ceil(minimumCheckSeconds - (Date.now() - checkedAt.getTime()) / 1000)) : 0;
  const scopeRows: InboxScope = inboxScope(ctx);
  // The lease decides: without a healthy one the pilot store refuses to serve its rows, so the screen
  // says that instead of showing mail it could not then act on.
  const healthy = await requireGmailRetentionHealthy(ctx.db).then(() => true).catch(() => false);
  if (!healthy) {
    return { items: [], checkedAt, nextCheckInSeconds, withheldReason:
      "The mailbox rows are withheld until the pilot retention lease is healthy again.", trouble };
  }
  const { rows } = await ctx.db.query<ItemRow>(
    `select i.message_key, i.kind, i.disposition, i.sender, i.subject, i.received_at,
            i.attachment_declared as attachment_count, i.parts_listed, i.inquiry_id, x.id as intake_id, x.decision,
            exists (select 1 from gc_gmail_test_inquiries q
                     where (q.org_id,q.binding_id) = (i.org_id,i.binding_id) and q.reply_message_key = i.message_key)
              as reply_recorded,
            exists (select 1 from gc_gmail_followup_replies fr
                      join gc_gmail_test_followups f on f.id = fr.followup_id
                     where (f.org_id,f.binding_id) = (i.org_id,i.binding_id) and fr.message_key = i.message_key)
              as answer_recorded
       from gc_gmail_live_inbox_items i
       join gc_gmail_readonly_accounts a on (a.org_id,a.binding_id) = (i.org_id,i.binding_id) and a.user_id = $3
       left join gc_gmail_live_intakes x
         on (x.org_id,x.binding_id,x.source_message_key) = (i.org_id,i.binding_id,i.message_key)
      where (i.org_id,i.binding_id) = ($1,$2) and i.expires_at > clock_timestamp()
      order by i.received_at desc nulls last, i.detected_at desc
      limit 50`,
    [...scope(ctx), scopeRows.ownerUserId],
  );
  return { checkedAt, nextCheckInSeconds, withheldReason: null, trouble, items: rows.map((row) => ({
    ref: row.message_key, kind: row.kind, disposition: row.disposition, sender: row.sender,
    subject: row.subject, receivedAt: row.received_at, attachmentCount: row.attachment_count,
    partsListed: row.parts_listed, decision: row.decision ?? null, inquiryId: row.inquiry_id,
    recorded: row.kind === "inquiry_reply"
      ? row.reply_recorded || row.answer_recorded : row.intake_id !== null,
  })) };
}
