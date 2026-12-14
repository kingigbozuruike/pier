import pg from "pg";
import { getConfig } from "../config";

// DATE columns are business dates: keep them as YYYY-MM-DD strings rather
// than letting the driver turn them into local-time Date objects.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

export type Db = pg.Pool | pg.PoolClient;

const globalForPool = globalThis as unknown as { pierPool?: pg.Pool };

export function getPool(): pg.Pool {
  if (!globalForPool.pierPool) {
    const pool = new pg.Pool({ connectionString: getConfig().databaseUrl, max: 10 });
    // An idle connection dropped by the server must not crash the process; the pool replaces it.
    pool.on("error", (error) => console.error("database pool: idle connection error:", error.message));
    globalForPool.pierPool = pool;
  }
  return globalForPool.pierPool;
}

export async function closePool(): Promise<void> {
  const pool = globalForPool.pierPool;
  globalForPool.pierPool = undefined;
  await pool?.end();
}

export async function withTx<T>(fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint?: string };
  return e?.code === "23505" && (constraint === undefined || e.constraint === constraint);
}
