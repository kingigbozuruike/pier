import { migrate, recreateDatabase } from "../src/server/db/migrate";
import { seedSynthetic } from "../src/server/db/seed";
import { loadLocalEnv, requireEnv } from "./env";

// Local only: drops the dev database, then migrates and seeds it from empty.
loadLocalEnv();
if (process.env.PIER_MODE !== "local") {
  console.error("db:reset only runs when PIER_MODE=local");
  process.exit(1);
}
const url = requireEnv("DATABASE_URL");
await recreateDatabase(url);
const result = await migrate(url);
await seedSynthetic(url, process.env.PIER_MODE);
console.log(`database recreated: ${result.applied.length} migrations applied, synthetic seed loaded`);
