import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

export const SEED_FILE = path.resolve(process.cwd(), "db/seeds/synthetic.sql");

/** Loads synthetic orgs and users. Never run against a shared environment. */
export async function seedSynthetic(databaseUrl: string, mode: string | undefined): Promise<void> {
  if (mode !== "local") {
    throw new Error("Synthetic seeds may only be loaded when PIER_MODE=local");
  }
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(await readFile(SEED_FILE, "utf8"));
  } finally {
    await client.end();
  }
}
