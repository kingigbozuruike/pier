/**
 * Local, synthetic end-to-end run of the headless sourcing engine:
 * load the electrical supplier directory, submit a takeoff, run the planning
 * worker once, print the decision trace and check the plan replays.
 * Nothing is sent to anyone. Usage: npm run sourcing:demo -- [takeoff.csv] [job-reference]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Actor } from "../src/server/actor";
import { getConfig } from "../src/server/config";
import { closePool, getPool } from "../src/server/db/pool";
import { importSupplierDirectory } from "../src/server/sourcing/directory";
import { getSourcingRun, replaySourcingRun, startSourcingFromTakeoff } from "../src/server/sourcing/service";
import { renderDecisionTrace } from "../src/server/sourcing/trace";
import { getObjectStore } from "../src/server/storage/object-store";
import { drainJobs } from "../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../src/server/workflow/registry";
import { electricalDirectory, electricalJob, electricalTakeoff } from "../tests/fixtures/sourcing/harness";
import { loadLocalEnv } from "./env";

loadLocalEnv();
if (getConfig().mode !== "local") {
  console.error("sourcing:demo runs only with PIER_MODE=local against synthetic data.");
  process.exit(1);
}

const [fileArg, jobArg] = process.argv.slice(2);
const { rows } = await getPool().query(
  `select u.id, u.display_name, m.org_id, m.role, o.name as org_name
     from users u join memberships m on m.user_id = u.id join orgs o on o.id = m.org_id
    where u.is_synthetic and lower(u.email) = 'avery@northbank.example'`,
);
if (!rows[0]) {
  console.error("Synthetic seed not loaded. Run npm run db:reset first.");
  process.exit(1);
}
const actor: Actor = { userId: rows[0].id, orgId: rows[0].org_id, role: rows[0].role, displayName: rows[0].display_name, orgName: rows[0].org_name };

const plusDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const file = fileArg ? { filename: path.basename(fileArg), bytes: readFileSync(fileArg) } : electricalTakeoff();

try {
  await importSupplierDirectory(actor, electricalDirectory());
  const started = await startSourcingFromTakeoff(
    getObjectStore(),
    actor,
    electricalJob({ jobReference: jobArg ?? "NB-ELEC-DEMO", needBy: plusDays(60), responseDue: plusDays(21) }),
    file,
  );
  console.log(`${started.replay ? "Reopened" : "Created"} run ${started.runId} (scope rev ${started.revisionNo})`);
  const jobs = await drainJobs(JOB_DEFINITIONS, { workerId: "sourcing-demo" });
  console.log(`Worker: ${JSON.stringify(jobs)}\n`);
  process.stdout.write(renderDecisionTrace(await getSourcingRun(actor, started.runId)));
  const replay = await replaySourcingRun(actor, started.runId);
  console.log(`\nReplay from pinned facts: ${replay.identical ? "identical" : `DIFFERENT (${replay.reason ?? "output changed"})`}`);
} finally {
  await closePool();
}
