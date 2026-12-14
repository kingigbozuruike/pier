import { migrate } from "../src/server/db/migrate";
import { loadLocalEnv, requireEnv } from "./env";

loadLocalEnv();
const result = await migrate(requireEnv("DATABASE_URL"));
for (const file of result.applied) console.log(`applied  ${file}`);
console.log(`${result.applied.length} applied, ${result.alreadyApplied.length} already up to date`);
