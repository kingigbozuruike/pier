import { createHash } from "node:crypto";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { admissionHeaders } from "../gc-intake/gmail-admission";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { recordLiveIntake } from "../gc-intake/gmail-live-intake";
import { inboxScope, resolveInboxItem } from "../gc-intake/live-inbox";
import { pendingIntake } from "./brief";
import { isTransientFailure, pilotFailure } from "./failure";
import { checkPilotMailbox, listPilotMailbox, recordMailboxTrouble, type PilotMailboxItem } from "./mailbox";
import { countModelCalls, type PilotModel } from "./model";
import { isProviderRejection } from "../model/provider-error";

/**
 * The work the screen does on its own, and the only place it does it.
 *
 * One check of the mailbox, then at most one project message interpreted — once per message, whatever
 * the number of reloads, tabs or restarts. Three things keep that promise: the check is throttled, the
 * interpretation holds a lock on the message, and the intake row is unique on the message key. An
 * attempt that fails is counted, so the next render does not pay for it again; a person's "Try again"
 * is the one retry a message gets.
 *
 * A sender Gmail cannot vouch for is never read automatically. The message is held with a plain line
 * on screen and no retry, because retrying would fail exactly the same way.
 */
export type PilotAdvanceOutcome =
  | { state: "quiet" }
  | { state: "read"; ref: string }
  | { state: "held"; ref: string }
  | { state: "failed"; ref: string; message: string };

const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

/**
 * The line an attempt carries from the moment it starts until its answer is settled. While the attempt
 * is younger than the provider's own call it means a read is in flight; after that the read died with
 * its process — a restart, a sleeping laptop — and the sentence a person already understands is the
 * failure, with its one retry.
 */
export const readingInFlight = "Pier has not finished reading this message.";
/**
 * One read is up to five calls in turn (four documents and the email), each allowed 90 seconds by the
 * transport, so a read that is merely slow must not be shown as lost before the last of them can finish.
 */
export const readingInFlightMs = 5 * 90_000 + 30_000;
/** What a read that died with its process says, when its attempt has outlived the call it started. */
export const readLostCopy = "Pier could not finish reading that message.";

/** The automation's clock: whichever of the two is more recent, the mailbox's own check included. */
async function pendingProjectMessage(ctx: LiveContext): Promise<PilotMailboxItem | null> {
  const mailbox = await listPilotMailbox(ctx);
  const unread = mailbox.items.filter((item) =>
    item.kind === "project_message" && item.disposition === "candidate" && !item.recorded);
  return unread[0] ?? null;
}

export async function attemptRow(ctx: LiveContext, messageKey: string) {
  const { rows } = await ctx.db.query<{ attempts: number; outcome: string | null; last_error: string | null;
    updated_at: Date }>(
    `select attempts, outcome, last_error, updated_at from gc_live_pilot_attempts
      where (org_id,binding_id,message_key) = ($1,$2,$3) and expires_at > clock_timestamp()`,
    [...scope(ctx), messageKey],
  );
  return rows[0] ?? null;
}

/**
 * A message that carries documents cannot be read while Pier is not set up to read them: the paid
 * interpretation would record a project with documents and no packages, which is worse than waiting.
 * This is a state of the workspace, not a failure of the message, so it spends no attempt and clears by
 * itself as soon as the reader is enabled.
 */
export function documentReadingBlocked(ctx: LiveContext,
  item: { attachmentCount: number; partsListed: boolean }) {
  // A message that declared no parts and whose parts were never listed may still carry documents, and
  // one whose listing failed looks the same: unknown counts as carrying documents, because the cost of
  // being wrong the other way is a project with documents and no packages.
  return (item.attachmentCount > 0 || !item.partsListed) && ctx.documents !== true;
}

const blockedLogged = new Set<string>();

/** True while the attempt in hand is the read currently running, rather than one that died. */
export function readInFlight(attempt: { last_error: string | null; updated_at: Date } | null) {
  return attempt !== null && attempt.last_error === readingInFlight
    && Date.now() - attempt.updated_at.getTime() < readingInFlightMs;
}

async function recordAttempt(ctx: LiveContext, messageKey: string, outcome: "unverified" | "failed",
  error: string, attempts: number) {
  await ctx.db.query(
    `insert into gc_live_pilot_attempts (org_id, binding_id, message_key, attempts, outcome, last_error, updated_at, expires_at)
     values ($1,$2,$3,$4,$5,$6,now(), now() + interval '168 hours')
     on conflict (org_id,binding_id,message_key) do update
       set attempts = excluded.attempts, outcome = excluded.outcome, last_error = excluded.last_error,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
    [...scope(ctx), messageKey, attempts, outcome, error.slice(0, 300)],
  );
}

/**
 * Interpret one admitted message, once. The body digest is taken from the message itself, the
 * interpretation runs behind the model provider, and the record refuses a second copy of the same
 * message on its own unique key.
 */
async function interpret(ctx: LiveContext, item: PilotMailboxItem, model: PilotModel) {
  const row = await resolveInboxItem(inboxScope(ctx), item.ref);
  // The sender is settled from metadata before a byte of the body is fetched. Gmail's own verdict
  // decides whether the sender is who the From header says, and a message it cannot vouch for is held:
  // Pier does not read a sender's mail on the sender's word alone, and does not read it to find out.
  const headers = await ctx.pilot.liveTest(async (connector) =>
    admissionHeaders(await connector.inspectTestMessage(ctx.operator, row.provider_message_id, ctx.ready)));
  if (headers.authenticatedSender === undefined || headers.authenticatedSender !== headers.from.toLowerCase()) {
    return { held: true as const };
  }
  const text = await ctx.pilot.liveTest(async (connector) => {
    const selected = await connector.inspectTestMessage(ctx.operator, row.provider_message_id, ctx.ready);
    return connector.readTestText(ctx.operator, selected, ctx.ready,
      async () => { await requireGmailRetentionHealthy(ctx.db); });
  });
  const bodySha256 = createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  if (!model.enabled || !model.provider) throw new Error("Interpretation is disabled");
  await recordLiveIntake(ctx, { messageId: row.provider_message_id, bodySha256 },
    { enabled: true, provider: model.provider },
    { documents: { enabled: ctx.documents === true, provider: model.provider } });
  return { held: false as const };
}

export async function advancePilot(ctx: LiveContext, model: PilotModel, options: { retry?: string | null } = {})
  : Promise<PilotAdvanceOutcome> {
  if (!options.retry) {
    // A mailbox that cannot be read is not a state the screen invents; it stays as it is and the
    // reason is kept in the server log for whoever runs the mailbox.
    await checkPilotMailbox(ctx).catch((error: unknown) => {
      console.error("Live Pilot mailbox check failed:", error instanceof Error ? error.message : error);
    });
  }
  const item = await pendingProjectMessage(ctx);
  if (!item) return { state: "quiet" };
  if (documentReadingBlocked(ctx, item)) {
    if (!blockedLogged.has(item.ref)) {
      blockedLogged.add(item.ref);
      console.error("Live Pilot: not reading a message with attachments because document reading is off.",
        ctx.documentsReason ?? "");
    }
    return { state: "quiet" };
  }
  const attempt = await attemptRow(ctx, item.ref);
  const retrying = options.retry === item.ref;
  // The sentence a refusal left is stored, so a reload shows the same line without a second attempt.
  if (attempt && !retrying) {
    // Another pass, or another tab, is mid-call: nothing to report and nothing to pay.
    if (readInFlight(attempt)) return { state: "quiet" };
    if (attempt.outcome === "unverified") return { state: "held", ref: item.ref };
    return { state: "failed", ref: item.ref,
      message: attempt.last_error === readingInFlight ? readLostCopy
        : attempt.last_error ?? "Pier could not read that message." };
  }
  if (retrying && (attempt?.attempts ?? 0) >= 2) {
    return { state: "failed", ref: item.ref, message: attempt?.last_error ?? "Pier could not read that message." };
  }
  if (!model.enabled) return { state: "failed", ref: item.ref, message: model.reason };
  // One message at a time: a second project message waits until the first is approved or rejected, so
  // nothing is read and held behind a decision the person has not made yet. An approved intake is not
  // a decision pending — the screen is on its project then — so it never blocks the mailbox.
  if (await pendingIntake(ctx)) return { state: "quiet" };
  // One read at a time per message: two tabs, a reload and a poll cannot both pay for the same body.
  const client = await ctx.db.connect();
  let locked = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked", [`pilot-intake:${item.ref}`]);
    locked = rows[0]?.locked === true;
    if (!locked) return { state: "quiet" };
    // The attempt is on disk before the provider is called. A crash between the call and its answer
    // therefore leaves a message that says so and offers one retry, instead of a reload that pays for
    // the same body again with nothing recorded anywhere.
    const attempts = Math.min((attempt?.attempts ?? 0) + 1, 2);
    await recordAttempt(ctx, item.ref, "failed", readingInFlight, attempts);
    const counted = countModelCalls(model);
    try {
      const result = await interpret(ctx, item, counted.model);
      if (result.held) {
        await recordAttempt(ctx, item.ref, "unverified",
          "Gmail reported no usable authentication result for this sender.", attempts);
        return { state: "held", ref: item.ref };
      }
      await ctx.db.query(
        `delete from gc_live_pilot_attempts where (org_id,binding_id,message_key) = ($1,$2,$3)`,
        [...scope(ctx), item.ref],
      ).catch(() => undefined);
      return { state: "read", ref: item.ref };
    } catch (error) {
      // A busy mailbox, or trouble reaching it before the model was called, cost nothing and read nothing:
      // the attempt this pass wrote is taken back and the message is read on a later pass.
      if (!counted.called() && isTransientFailure(error)) {
        console.error("Live Pilot message not read yet:", error instanceof Error ? error.message : error);
        await recordMailboxTrouble(ctx, error);
        if (attempt) await recordAttempt(ctx, item.ref, attempt.outcome === "unverified" ? "unverified" : "failed",
          attempt.last_error ?? "", attempt.attempts);
        else {
          await ctx.db.query(
            `delete from gc_live_pilot_attempts where (org_id,binding_id,message_key) = ($1,$2,$3)`,
            [...scope(ctx), item.ref]).catch(() => undefined);
        }
        return { state: "quiet" };
      }
      const message = pilotFailure(error);
      // A response the provider refused cost nothing and read nothing, so it does not spend the
      // message's attempt: the person's retry is still there once the cause is fixed.
      await recordAttempt(ctx, item.ref, "failed", message, isProviderRejection(error) ? (attempt?.attempts ?? 0) : attempts);
      return { state: "failed", ref: item.ref, message };
    }
  } finally {
    if (locked) {
      await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [`pilot-intake:${item.ref}`])
        .catch(() => undefined);
    }
    client.release();
  }
}
