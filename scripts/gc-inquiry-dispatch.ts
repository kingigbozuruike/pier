import { closePool } from "../src/server/db/pool";
import { dispatchNextInquiry } from "../src/server/gc-intake/inquiry";
import { loadLocalEnv } from "./env";
import { intakeDemoActor, requireLocalIntakeDemo } from "./gc-intake-demo";

loadLocalEnv();
try {
  requireLocalIntakeDemo();
  const result = await dispatchNextInquiry(intakeDemoActor);
  console.log(result ? `Synthetic inquiry ${result.id}: ${result.status}. No email delivered.` : "No synthetic inquiry ready for dispatch.");
} finally {
  await closePool();
}
