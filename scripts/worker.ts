/** Background worker for durable workflow jobs. Stops cleanly on SIGINT/SIGTERM. */
import { closePool } from "../src/server/db/pool";
import { syntheticMailAdapter } from "../src/server/sourcing/outbox";
import { runSourcingWorkerCycle } from "../src/server/sourcing/worker";
import { getObjectStore } from "../src/server/storage/object-store";
import { defaultWorkerId } from "../src/server/workflow/jobs";
import { loadLocalEnv } from "./env";
import { preparePendingBatches } from "../src/server/sourcing/prepare-pending";

loadLocalEnv();
const workerId = defaultWorkerId();
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
console.log(`worker ${workerId} started`);
while (!stopping) {
  try {
    const { jobs: counts, failedMailboxIds } = await runSourcingWorkerCycle({
      store: getObjectStore(), adapter: syntheticMailAdapter, workerId, maxJobs: 50,
    });
    await preparePendingBatches();
    if (counts.succeeded + counts.retry + counts.failed + counts.lease_lost > 0) console.log(new Date().toISOString(), counts);
    if (failedMailboxIds.length) console.error("worker: synthetic mailbox polling failed:", failedMailboxIds);
  } catch (error) {
    console.error("worker: poll failed:", error instanceof Error ? error.message : error);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
await closePool();
console.log(`worker ${workerId} stopped`);
