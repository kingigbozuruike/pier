import { existsSync } from "node:fs";
import { migrate, recreateDatabase } from "../../src/server/db/migrate";
import { seedSynthetic } from "../../src/server/db/seed";

/**
 * Builds a dedicated test database from empty: recreate, migrate, then seed.
 * Skipped for runs that only touch tests/unit.
 */
const databaseName = (url: string | undefined) => (url ? new URL(url).pathname.slice(1) : null);

export default async function setup() {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is not set. Copy .env.example to .env.local first.");
  if (databaseName(url) === databaseName(process.env.DATABASE_URL)) {
    throw new Error("TEST_DATABASE_URL must name a different database than DATABASE_URL: the test run recreates it.");
  }
  process.env.DATABASE_URL = url;
  process.env.PIER_MODE = "local";
  process.env.PIER_LOCAL_STORAGE_DIR = ".pier-data/test-artifacts";
  const onlyUnit = process.argv.some((a) => a.includes("tests/unit")) && !process.argv.some((a) => a.includes("tests/integration"));
  if (onlyUnit) return;
  await recreateDatabase(url);
  await migrate(url);
  await seedSynthetic(url, "local");
}
