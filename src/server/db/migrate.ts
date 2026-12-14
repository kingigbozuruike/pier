import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

export const MIGRATIONS_DIR = path.resolve(process.cwd(), "db/migrations");

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

/**
 * Applies checked-in, versioned SQL files in filename order. Each file runs in
 * its own transaction; an applied file whose contents changed is an error.
 */
export async function migrate(databaseUrl: string, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  try {
    await client.query("select pg_advisory_lock(hashtext('pier_migrations'))");
    await client.query(`
      create table if not exists schema_migrations (
        version text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )`);
    const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
    const done = new Map<string, string>(
      (await client.query("select version, checksum from schema_migrations")).rows.map(
        (r: { version: string; checksum: string }) => [r.version, r.checksum],
      ),
    );
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const previous = done.get(file);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(`Migration ${file} was modified after it was applied`);
        }
        result.alreadyApplied.push(file);
        continue;
      }
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (version, checksum) values ($1, $2)", [file, checksum]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`);
      }
      result.applied.push(file);
    }
    return result;
  } finally {
    await client.query("select pg_advisory_unlock(hashtext('pier_migrations'))").catch(() => undefined);
    await client.end();
  }
}

/** Drops and recreates a database. Local and test use only. */
export async function recreateDatabase(databaseUrl: string): Promise<void> {
  const url = new URL(databaseUrl);
  const name = url.pathname.slice(1);
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe database name: ${name}`);
  const host = url.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("Refusing to recreate a database that is not on localhost");
  }
  // Connect with explicit fields so URL options such as ?host= cannot redirect the drop.
  const admin = new pg.Client({
    host,
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: "postgres",
  });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
}
