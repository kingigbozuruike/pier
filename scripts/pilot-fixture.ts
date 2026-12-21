import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { migrate, recreateDatabase } from "../src/server/db/migrate";
import { seedSynthetic } from "../src/server/db/seed";
import { isPilotDatabaseUrl } from "../src/server/auth/pilot-signin";
import { PILOT_BINDING, PILOT_MAILBOX, PILOT_ORG, PILOT_PAIRING_CODE, PILOT_USER } from "./pilot-fixture-ids";

/**
 * Prepare the offline pilot store for a browser run.
 *
 * It builds the dedicated pilot database, seeds the synthetic tenant, records the one mailbox this
 * run is connected to and writes the protected policy file the admission rule and the trade
 * directory are read from. Nothing here touches a live mailbox, a provider or the product database:
 * the run it prepares reads fixtures through the offline transport.
 *
 * The pairing code is printed because this is a fixture run on a loopback address; the live pilot
 * issues its own code through `scripts/pilot-pair.ts` and never prints it.
 */

const databaseUrl = process.env.DATABASE_URL ?? "";
const policyFile = process.env.PIER_GMAIL_POLICY_FILE?.trim() || ".pier-data/pilot-offline/review-policy.json";

if (process.env.PIER_MODE !== "local") throw new Error("The offline pilot fixture is a local run only.");
if (!isPilotDatabaseUrl(databaseUrl)) {
  throw new Error("DATABASE_URL must be the dedicated loopback pilot database (127.0.0.1/pier_gmail_local).");
}

await recreateDatabase(databaseUrl);
await migrate(databaseUrl);
await seedSynthetic(databaseUrl, "local");

// A run starts with an empty mailbox: what a previous run delivered or sent is not this run's mail.
// It also starts held, so mail arrives when the run says it does rather than while the store is being
// built — a mailbox that fills itself before anyone looks is a fixture, not a morning.
const mailboxDir = process.env.PIER_PILOT_OFFLINE_DIR?.trim() || ".pier-data/pilot-offline/mailbox";
await rm(mailboxDir, { recursive: true, force: true });
await mkdir(mailboxDir, { recursive: true });
await writeFile(path.join(mailboxDir, "hold.json"), "{}\n");

const pg = (await import("pg")).default;
const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
try {
  await client.query(
    `insert into gc_gmail_readonly_accounts
       (org_id, binding_id, user_id, provider_subject, mailbox_address, sealed_refresh_token, history_id)
     values ($1,$2,$3,'offline-fixture',$4,$5,'1') on conflict do nothing`,
    [PILOT_ORG, PILOT_BINDING, PILOT_USER, PILOT_MAILBOX, "fixture".repeat(10)],
  );
  // The pilot store refuses to serve rows without a healthy retention lease; the offline run keeps a
  // fresh one rather than running the cleanup worker.
  await client.query(
    `insert into gc_gmail_retention_health (singleton, worker_id, healthy_at) values (true, $1, clock_timestamp())
     on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
    ["00000000-0000-4000-e000-000000000001"],
  );
  const code = createHash("sha256").update(PILOT_PAIRING_CODE, "utf8").digest("hex");
  await client.query("delete from gc_pilot_pairing_codes where org_id = $1 and binding_id = $2",
    [PILOT_ORG, PILOT_BINDING]);
  await client.query(
    `insert into gc_pilot_pairing_codes (org_id, binding_id, user_id, code_sha256, expires_at)
     values ($1,$2,$3,$4, now() + interval '10 minutes')`,
    [PILOT_ORG, PILOT_BINDING, PILOT_USER, code],
  );
} finally {
  await client.end();
}

const directory = path.resolve(process.cwd(), "docs/demo/summit/trade-directory.csv");
const target = path.resolve(process.cwd(), policyFile);
await mkdir(path.dirname(target), { recursive: true });
await writeFile(target, JSON.stringify({
  projects: [{ projectId: "00000000-0000-4000-8000-000000000001", jobIds: ["SUM-104"],
    subjectPhrases: ["Summit Office Development"] }],
  directoryFile: directory,
}, null, 2) + "\n", { mode: 0o600 });

console.log(JSON.stringify({ orgId: PILOT_ORG, bindingId: PILOT_BINDING, mailbox: PILOT_MAILBOX,
  policyFile: target, pairingCode: PILOT_PAIRING_CODE }));
