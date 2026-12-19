import { randomBytes } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { issuePilotPairingCode, PILOT_PAIRING_TTL_MS, pilotSignInConfig } from "../src/server/auth/pilot-signin";

/**
 * Issues one short-lived, single-use pairing code for the dedicated local pilot and writes it to a
 * protected local file (mode 0600, replaced atomically). The code is never printed, logged or put in
 * a URL; the operator reads it from that file and types it into the pilot sign-in form.
 */
async function pairingFile() {
  const configured = process.env.PIER_PILOT_PAIRING_FILE?.trim();
  if (!configured || !path.isAbsolute(configured)) {
    throw new Error("PIER_PILOT_PAIRING_FILE must be an absolute path outside version control");
  }
  return configured;
}

async function writeProtected(file: string, code: string) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.pier-pairing-${randomBytes(8).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${code}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function main() {
  if (process.env.PIER_MODE !== "local") throw new Error("Pilot pairing requires PIER_MODE=local");
  const config = pilotSignInConfig();
  const file = await pairingFile();
  const db = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  try {
    const pairing = await issuePilotPairingCode(db, config);
    await writeProtected(file, pairing.code);
    const minutes = Math.round(PILOT_PAIRING_TTL_MS / 60_000);
    console.log(`Pairing code written to ${file} (mode 0600, ${minutes} minutes, single use).`);
    console.log(`Sign in at ${config.origin} on this Mac, then delete the file.`);
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Pilot pairing failed");
  process.exitCode = 1;
});
