import type pg from "pg";

/** Acquire before locking a sourcing run or its package for a buyer action. */
export async function lockSourcingJob(tx: pg.PoolClient, orgId: string, jobReference: string): Promise<void> {
  await tx.query(
    "select pg_advisory_xact_lock(hashtext('sourcing:' || $1::text || ':' || lower(btrim($2))))",
    [orgId, jobReference],
  );
}
