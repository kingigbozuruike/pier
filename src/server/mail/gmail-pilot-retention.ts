import { setTimeout as pause } from "node:timers/promises";
import type pg from "pg";

const batchSize = 100;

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
    const { rows } = await client.query<{ pilot_count: number; marker_count: number }>(
      `with pilot as (
         select org_id,binding_id,message_key from gc_gmail_pilot_items
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), markers as (
         select org_id,binding_id,message_key from gc_gmail_admission_markers
         where expires_at <= $1 order by expires_at limit $2 for update skip locked
       ), removed_pilot as (
         delete from gc_gmail_pilot_items i using pilot p
         where (i.org_id,i.binding_id,i.message_key) = (p.org_id,p.binding_id,p.message_key)
         returning 1
       ), removed_markers as (
         delete from gc_gmail_admission_markers i using markers p
         where (i.org_id,i.binding_id,i.message_key) = (p.org_id,p.binding_id,p.message_key)
         returning 1
       ) select (select count(*)::int from removed_pilot) as pilot_count,
                (select count(*)::int from removed_markers) as marker_count`,
      [now, batchSize],
    );
    await client.query("commit");
    return rows[0]?.pilot_count === batchSize || rows[0]?.marker_count === batchSize;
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
  sleep = (milliseconds: number, abort: AbortSignal) => pause(milliseconds, undefined, { signal: abort }),
) {
  while (!signal.aborted) {
    try {
      const more = await purgeExpiredGmailPilotData(db, new Date(), signal);
      if (!signal.aborted) await sleep(more ? 25 : 60_000, signal);
    } catch {
      if (!signal.aborted) throw new Error("Gmail pilot retention worker failed");
    }
  }
}
