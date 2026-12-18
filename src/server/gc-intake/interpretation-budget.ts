import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { withTx } from "../db/pool";

const ledger = "611eb7c4-aeec-40fd-84d0-5e6a898dbcea";
const event = "gc_interpretation.reserved";
const capMicros = 3_000_000;

export async function reserveInterpretationBudget(actor: Actor, worstCaseMicros: number) {
  if (!Number.isSafeInteger(worstCaseMicros) || worstCaseMicros < 1 || worstCaseMicros > capMicros) {
    throw new Error("Interpretation cost cannot be bounded");
  }
  return reserve(actor, () => worstCaseMicros);
}

export async function haltInterpretationBudget(actor: Actor) {
  return reserve(actor, (reserved) => capMicros - reserved);
}

async function reserve(actor: Actor, amount: (reserved: number) => number) {
  return withTx(async (db) => {
    await db.query("set transaction isolation level read committed");
    await db.query("set local synchronous_commit = on");
    await db.query("select pg_advisory_xact_lock(hashtext($1), hashtext($2))", [event, ledger]);
    const { rows } = await db.query<{ metadata: { worstCaseMicros?: unknown } }>(
      `select metadata from audit_events where entity_id = $1 and entity_type = 'gc_interpretation_budget' and event_type = $2`,
      [ledger, event],
    );
    let reserved = 0;
    for (const { metadata } of rows) {
      const amount = metadata?.worstCaseMicros;
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1 || amount > capMicros) {
        throw new Error("Interpretation budget ledger is invalid");
      }
      reserved += amount;
      if (reserved > capMicros) throw new Error("Interpretation budget ledger is invalid");
    }
    const worstCaseMicros = amount(reserved);
    if (worstCaseMicros === 0 && reserved === capMicros) return;
    if (worstCaseMicros < 1 || reserved + worstCaseMicros > capMicros) throw new Error("Interpretation budget exhausted");
    await recordAudit(db, actor, {
      eventType: event, entityType: "gc_interpretation_budget", entityId: ledger, metadata: { worstCaseMicros },
    });
  });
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
