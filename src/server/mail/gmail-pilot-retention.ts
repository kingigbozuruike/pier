import { setTimeout as pause } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Db } from "../db/pool";

const batchSize = 100;
const noOverdue = `not exists (select 1 from gc_gmail_pilot_items where expires_at <= clock_timestamp())
  and not exists (select 1 from gc_gmail_admission_markers where expires_at <= clock_timestamp())
  and not exists (select 1 from gc_gmail_test_inquiries where expires_at <= clock_timestamp())
  and not exists (select 1 from gc_gmail_live_intakes where expires_at <= clock_timestamp())
  and not exists (select 1 from gc_gmail_live_intake_attachments where expires_at <= clock_timestamp())
  and not exists (select 1 from gc_gmail_live_inbox_items where expires_at <= clock_timestamp())`;

export async function requireGmailRetentionHealthy(db: Db) {
  const { rows } = await db.query<{ healthy: boolean }>(
    `select exists (select 1 from gc_gmail_retention_health where healthy_at > clock_timestamp() - interval '90 seconds')
      and ${noOverdue} as healthy`,
  );
  if (rows[0]?.healthy !== true) throw new Error("Gmail metadata reads paused: retention is not healthy");
}

export async function purgeExpiredGmailPilotData(db: pg.Pool, now = new Date(), signal?: AbortSignal) {
  if (signal?.aborted) return false;
  const client = await db.connect().catch(() => { throw new Error("Gmail pilot retention sweep failed"); });
  let discard = false;
  const onClientError = () => { discard = true; };
  client.on("error", onClientError);
  try {
    if (signal?.aborted) return false;
    await client.query("begin");
    await client.query("set local statement_timeout = '2s'");
    await client.query("set local lock_timeout = '250ms'");
    if (signal?.aborted) {
      await client.query("rollback");
      return false;
    }
    const { rows } = await client.query<{ pilot_count: number; marker_count: number; inquiry_count: number;
      intake_count: number; attachment_count: number; inbox_count: number }>(
      `with pilot as (
         select org_id,binding_id,message_key from gc_gmail_pilot_items
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), markers as (
         select org_id,binding_id,message_key from gc_gmail_admission_markers
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), inquiries as (
         select id from gc_gmail_test_inquiries
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), intakes as (
         select id from gc_gmail_live_intakes
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), attachments as (
         select id from gc_gmail_live_intake_attachments
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), inbox as (
         select org_id,binding_id,message_key from gc_gmail_live_inbox_items
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), removed_inquiries as (
         delete from gc_gmail_test_inquiries i using inquiries p where i.id = p.id returning 1
       ), removed_attachments as (
         delete from gc_gmail_live_intake_attachments i using attachments p where i.id = p.id returning 1
       ), removed_intakes as (
         delete from gc_gmail_live_intakes i using intakes p where i.id = p.id returning 1
       ), removed_inbox as (
         delete from gc_gmail_live_inbox_items i using inbox p
         where (i.org_id,i.binding_id,i.message_key) = (p.org_id,p.binding_id,p.message_key)
         returning 1
       ), removed_pilot as (
         delete from gc_gmail_pilot_items i using pilot p
         where (i.org_id,i.binding_id,i.message_key) = (p.org_id,p.binding_id,p.message_key)
         returning 1
       ), removed_markers as (
         delete from gc_gmail_admission_markers i using markers p
         where (i.org_id,i.binding_id,i.message_key) = (p.org_id,p.binding_id,p.message_key)
         returning 1
       ) select (select count(*)::int from removed_pilot) as pilot_count,
                (select count(*)::int from removed_markers) as marker_count,
                (select count(*)::int from removed_inquiries) as inquiry_count,
                (select count(*)::int from removed_intakes) as intake_count,
                (select count(*)::int from removed_attachments) as attachment_count,
                (select count(*)::int from removed_inbox) as inbox_count`,
      [now, batchSize],
    );
    await client.query("commit");
    return rows[0]?.pilot_count === batchSize || rows[0]?.marker_count === batchSize
      || rows[0]?.inquiry_count === batchSize || rows[0]?.intake_count === batchSize
      || rows[0]?.attachment_count === batchSize || rows[0]?.inbox_count === batchSize;
  } catch {
    if (!discard) await client.query("rollback").catch(() => { discard = true; });
    throw new Error("Gmail pilot retention sweep failed");
  } finally {
    client.release(discard);
    client.off("error", onClientError);
  }
}

export async function runGmailPilotRetention(
  db: pg.Pool, signal: AbortSignal,
  sleep: (milliseconds: number, abort: AbortSignal) => Promise<void> =
    (milliseconds, abort) => pause(milliseconds, undefined, { signal: abort }),
) {
  const workerId = randomUUID();
  let published = false;
  const clear = async () => {
    if (published) {
      await db.query("delete from gc_gmail_retention_health where worker_id = $1", [workerId]);
      published = false;
    }
  };
  try {
    while (!signal.aborted) {
      const more = await purgeExpiredGmailPilotData(db, new Date(), signal);
      if (signal.aborted) break;
      if (!more) {
        const { rowCount } = await db.query(
          `insert into gc_gmail_retention_health(singleton,worker_id,healthy_at)
           select true,$1,now() where ${noOverdue}
           on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
          [workerId],
        );
        if (rowCount) published = true;
        else await clear();
      } else await clear();
      await sleep(more ? 25 : 60_000, signal);
    }
  } catch {
    if (!signal.aborted) throw new Error("Gmail pilot retention worker failed");
  } finally {
    await clear().catch(() => { throw new Error("Gmail pilot retention health could not be cleared"); });
  }
}
