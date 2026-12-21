import { createHash } from "node:crypto";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { admissionHeaders } from "../gc-intake/gmail-admission";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { recordLiveIntake } from "../gc-intake/gmail-live-intake";
import { inboxScope, resolveInboxItem } from "../gc-intake/live-inbox";
import { pilotFailure } from "./failure";
import { checkPilotMailbox, listPilotMailbox, type PilotMailboxItem } from "./mailbox";
import type { PilotModel } from "./model";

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

/** The automation's clock: whichever of the two is more recent, the mailbox's own check included. */
async function pendingProjectMessage(ctx: LiveContext): Promise<PilotMailboxItem | null> {
  const mailbox = await listPilotMailbox(ctx);
  const unread = mailbox.items.filter((item) =>
    item.kind === "project_message" && item.disposition === "candidate" && !item.recorded);
  return unread[0] ?? null;
}

export async function attemptRow(ctx: LiveContext, messageKey: string) {
  const { rows } = await ctx.db.query<{ attempts: number; outcome: string | null; last_error: string | null }>(
    `select attempts, outcome, last_error from gc_live_pilot_attempts
      where (org_id,binding_id,message_key) = ($1,$2,$3) and expires_at > clock_timestamp()`,
    [...scope(ctx), messageKey],
  );
  return rows[0] ?? null;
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
  const inspected = await ctx.pilot.liveTest(async (connector) => {
    const selected = await connector.inspectTestMessage(ctx.operator, row.provider_message_id, ctx.ready);
    const text = await connector.readTestText(ctx.operator, selected, ctx.ready,
      async () => { await requireGmailRetentionHealthy(ctx.db); });
    return { headers: admissionHeaders(selected), text };
  });
  // Gmail's own verdict decides whether the sender is who the From header says. A message it cannot
  // vouch for is held: Pier does not read a sender's mail on the sender's word alone.
  if (inspected.headers.authenticatedSender === undefined ||
      inspected.headers.authenticatedSender !== inspected.headers.from.toLowerCase()) return { held: true as const };
  const bodySha256 = createHash("sha256").update(Buffer.from(inspected.text, "utf8")).digest("hex");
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
  const attempt = await attemptRow(ctx, item.ref);
  const retrying = options.retry === item.ref;
  // The sentence a refusal left is stored, so a reload shows the same line without a second attempt.
  if (attempt && !retrying) {
    return attempt.outcome === "unverified" ? { state: "held", ref: item.ref }
      : { state: "failed", ref: item.ref, message: attempt.last_error ?? "Pier could not read that message." };
  }
  if (retrying && (attempt?.attempts ?? 0) >= 2) {
    return { state: "failed", ref: item.ref, message: attempt?.last_error ?? "Pier could not read that message." };
  }
  if (!model.enabled) return { state: "failed", ref: item.ref, message: model.reason };
  // One read at a time per message: two tabs, a reload and a poll cannot both pay for the same body.
  const client = await ctx.db.connect();
  let locked = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked", [`pilot-intake:${item.ref}`]);
    locked = rows[0]?.locked === true;
    if (!locked) return { state: "quiet" };
    try {
      const result = await interpret(ctx, item, model);
      if (result.held) {
        await recordAttempt(ctx, item.ref, "unverified",
          "Gmail reported no usable authentication result for this sender.", 1);
        return { state: "held", ref: item.ref };
      }
      return { state: "read", ref: item.ref };
    } catch (error) {
      const message = pilotFailure(error);
      await recordAttempt(ctx, item.ref, "failed", message, Math.min((attempt?.attempts ?? 0) + 1, 2));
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
