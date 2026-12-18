import { setTimeout as pause } from "node:timers/promises";
import type { Db } from "../db/pool";

export async function purgeExpiredGmailPilotData(db: Db, now = new Date()) {
  try {
    await db.query(
      `with retained as (
         delete from gc_gmail_pilot_items where expires_at <= $1
       ) delete from gc_gmail_admission_markers where expires_at <= $1`,
      [now],
    );
  } catch {
    throw new Error("Gmail pilot retention sweep failed");
  }
}

export async function runGmailPilotRetention(
  db: Db, signal: AbortSignal,
  sleep = (abort: AbortSignal) => pause(60_000, undefined, { signal: abort }),
) {
  while (!signal.aborted) {
    await purgeExpiredGmailPilotData(db);
    try {
      await sleep(signal);
    } catch {
      if (!signal.aborted) throw new Error("Gmail pilot retention wait failed");
    }
  }
}
