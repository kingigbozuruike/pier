import { randomUUID } from "node:crypto";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { withTx } from "../db/pool";

const ledger = "611eb7c4-aeec-40fd-84d0-5e6a898dbcea";
const event = "gc_interpretation.reserved";
const releasedEvent = "gc_interpretation.released";
const haltedEvent = "gc_interpretation.halted";
export const interpretationCapMicros = 6_000_000;
const capMicros = interpretationCapMicros;

type Db = Parameters<Parameters<typeof withTx>[0]>[0];

export async function reserveInterpretationBudget(actor: Actor, worstCaseMicros: number) {
  if (!Number.isSafeInteger(worstCaseMicros) || worstCaseMicros < 1 || worstCaseMicros > capMicros) {
    throw new Error("Interpretation cost cannot be bounded");
  }
  return reserve(actor, () => worstCaseMicros);
}

export async function haltInterpretationBudget(actor: Actor) {
  await withTx(async (db) => {
    await lockLedger(db);
    const { reserved, halted } = await readLedger(db);
    if (reserved < capMicros) await insertReservation(db, actor, capMicros - reserved);
    if (!halted) {
      await recordAudit(db, actor, { eventType: haltedEvent, entityType: "gc_interpretation_budget", entityId: ledger, metadata: {} });
    }
  });
}

/** Micros still available on the pilot ledger, for a UI that must say so before it spends. */
export async function remainingInterpretationMicros(db: Db) {
  const { reserved, halted } = await readLedger(db);
  return halted ? 0 : Math.max(0, capMicros - reserved);
}

async function insertReservation(db: Db, actor: Actor, worstCaseMicros: number) {
  const reservationId = randomUUID();
  await recordAudit(db, actor, {
    eventType: event, entityType: "gc_interpretation_budget", entityId: ledger, metadata: { worstCaseMicros, reservationId },
  });
  return reservationId;
}

async function readLedger(db: Db) {
  const { rows } = await db.query<{ event_type: string; metadata: { worstCaseMicros?: unknown; reservationId?: unknown; releasedMicros?: unknown } }>(
    `select event_type, metadata from audit_events
      where entity_id = $1 and entity_type = 'gc_interpretation_budget' and event_type in ($2, $3, $4) order by occurred_at, id`,
    [ledger, event, releasedEvent, haltedEvent],
  );
  const invalid = () => new Error("Interpretation budget ledger is invalid");
  const reservations = new Map<string, number>();
  const released = new Set<string>();
  let reserved = 0;
  const halted = rows.some((row) => row.event_type === haltedEvent);
  for (const { event_type, metadata } of rows) {
    const id = metadata?.reservationId;
    if (event_type === event) {
      const amount = metadata?.worstCaseMicros;
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1 || amount > capMicros) throw invalid();
      if (id !== undefined) {
        if (typeof id !== "string" || reservations.has(id)) throw invalid();
        reservations.set(id, amount);
      }
      reserved += amount;
    }
  }
  for (const { event_type, metadata } of rows) {
    if (event_type !== releasedEvent) continue;
    const id = metadata?.reservationId;
    const amount = metadata?.releasedMicros;
    const original = typeof id === "string" ? reservations.get(id) : undefined;
    if (original === undefined || released.has(id as string) || typeof amount !== "number" || !Number.isSafeInteger(amount)
      || amount < 1 || amount >= original) throw invalid();
    released.add(id as string);
    reserved -= amount;
  }
  if (reserved < 0 || reserved > capMicros) throw invalid();
  return { reserved, reservations, halted };
}

async function lockLedger(db: Db) {
  await db.query("set transaction isolation level read committed");
  await db.query("set local synchronous_commit = on");
  await db.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [event, ledger]);
}

export async function readInterpretationBudget() {
  return withTx(async (db) => {
    await lockLedger(db);
    const { reserved, halted } = await readLedger(db);
    return { capMicros, reservedMicros: reserved, remainingMicros: halted ? 0 : capMicros - reserved, halted };
  });
}

async function reserve(actor: Actor, amount: (reserved: number) => number) {
  return withTx(async (db) => {
    await lockLedger(db);
    const { reserved, halted } = await readLedger(db);
    const worstCaseMicros = amount(reserved);
    if (halted || worstCaseMicros < 1 || reserved + worstCaseMicros > capMicros) throw new Error("Interpretation budget exhausted");
    return insertReservation(db, actor, worstCaseMicros);
  });
}

/** Settles a reservation to its actual cost. Only returns unused headroom; an unreleased reservation stays fully counted. */
export async function releaseInterpretationBudget(actor: Actor, reservationId: string | null | undefined, actualMicros: number) {
  if (!reservationId || !Number.isSafeInteger(actualMicros) || actualMicros < 0) return;
  await withTx(async (db) => {
    await lockLedger(db);
    const { reservations } = await readLedger(db);
    const original = reservations.get(reservationId);
    if (original === undefined) throw new Error("Interpretation budget ledger is invalid");
    const releasedMicros = original - Math.max(actualMicros, 1);
    if (releasedMicros < 1) return;
    const { rowCount } = await db.query(
      `select 1 from audit_events where entity_id = $1 and event_type = $2 and metadata->>'reservationId' = $3`,
      [ledger, releasedEvent, reservationId]);
    if (rowCount) return;
    await recordAudit(db, actor, {
      eventType: releasedEvent, entityType: "gc_interpretation_budget", entityId: ledger, metadata: { reservationId, releasedMicros },
    });
  });
}

/** A call the provider refused produced no completion and no charge, so its whole reservation is returned. */
export async function releaseRefusedReservation(actor: Actor, reservationId: string | null | undefined) {
  await releaseInterpretationBudget(actor, reservationId, 0).catch(() => undefined);
}

export interface InterpretationUsage {
  responseId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  actualMicros: number;
  reservedMicros: number;
}

export async function recordInterpretationUsage(actor: Actor, usage: InterpretationUsage) {
  await withTx((db) => recordAudit(db, actor, {
    eventType: "gc_interpretation.usage", entityType: "gc_interpretation_budget", entityId: ledger, metadata: { ...usage },
  }));
}
