import { seedSynthetic } from "../src/server/db/seed";
import { loadLocalEnv, requireEnv } from "./env";

loadLocalEnv();
await seedSynthetic(requireEnv("DATABASE_URL"), process.env.PIER_MODE);
console.log("synthetic seed loaded");
