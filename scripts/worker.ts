/** Background worker for durable workflow jobs. Stops cleanly on SIGINT/SIGTERM. */
import { closePool } from "../src/server/db/pool";
import { defaultWorkerId, drainJobs } from "../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../src/server/workflow/registry";
import { loadLocalEnv } from "./env";

loadLocalEnv();
const workerId = defaultWorkerId();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
console.log(`worker ${workerId} started`);
while (!stopping) {
  try {
    const counts = await drainJobs(JOB_DEFINITIONS, { workerId, maxJobs: 50 });
    if (counts.succeeded + counts.retry + counts.failed + counts.lease_lost > 0) console.log(new Date().toISOString(), counts);
  } catch (error) {
    console.error("worker: poll failed:", error instanceof Error ? error.message : error);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
await closePool();
console.log(`worker ${workerId} stopped`);
