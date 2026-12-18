import pg from "pg";
import { purgeExpiredGmailPilotData, runGmailPilotRetention } from "../src/server/mail/gmail-pilot-retention";

async function main() {
  const action = process.argv[2];
  if (process.env.PIER_GMAIL_RETENTION_ENABLE !== "1" || process.argv.length !== 3 ||
      (action !== "once" && action !== "watch")) {
    throw new Error("Gmail pilot retention not enabled");
  }
  const url = new URL(process.env.PIER_GMAIL_DATABASE_URL ?? "");
  if (url.protocol !== "postgres:" || url.hostname !== "127.0.0.1" ||
      url.pathname !== "/pier_gmail_local" || url.search || url.hash) {
    throw new Error("Gmail retention requires its dedicated loopback database");
  }
  const db = new pg.Pool({
    connectionString: url.toString(), max: 1, connectionTimeoutMillis: 5000,
    lock_timeout: 250, statement_timeout: 2500,
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  let databaseFailed = false;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  db.on("error", () => {
    databaseFailed = true;
    stop();
  });
  try {
    if (action === "once") await purgeExpiredGmailPilotData(db);
    else await runGmailPilotRetention(db, controller.signal);
    if (databaseFailed) throw new Error("Gmail pilot retention database unavailable");
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await db.end();
  }
}

main().catch(() => {
  console.error("Gmail pilot retention stopped without confirming cleanup.");
  process.exitCode = 1;
});
