import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isUuid } from "../src/server/db/pool";
import { GmailReadOnlyPilot } from "../src/server/gc-intake/gmail-readonly-pilot";
import { googleGmailAccountTransport } from "../src/server/mail/gmail-google-transport";
import { connectLocalGmail } from "../src/server/mail/gmail-local-control";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Local Gmail configuration incomplete");
  return value;
}

function openLocalBrowser(url: URL) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", [url.toString()], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (status) => status === 0 ? resolve() : reject(new Error("Browser did not open")));
  });
}

async function main() {
  const action = process.argv[2];
  if (process.platform !== "darwin" || process.argv.length !== 3 || process.env.PIER_GMAIL_LOCAL_ENABLE !== "1" ||
      (action !== "connect" && action !== "disconnect")) {
    throw new Error("Local Gmail action not enabled");
  }
  const databaseUrl = new URL(required("PIER_GMAIL_DATABASE_URL"));
  if (databaseUrl.protocol !== "postgres:" || databaseUrl.hostname !== "127.0.0.1" ||
      databaseUrl.pathname !== "/pier_gmail_local" || databaseUrl.search || databaseUrl.hash) {
    throw new Error("Gmail pilot requires its dedicated loopback database");
  }
  const orgId = required("PIER_GMAIL_ORG_ID");
  const userId = required("PIER_GMAIL_OPERATOR_ID");
  const bindingId = required("PIER_GMAIL_BINDING_ID");
  const mailboxAddress = required("PIER_GMAIL_MAILBOX_ADDRESS");
  const clientId = required("PIER_GMAIL_CLIENT_ID");
  const clientSecret = required("PIER_GMAIL_CLIENT_SECRET");
  const encodedKey = required("PIER_GMAIL_TOKEN_ENCRYPTION_KEY");
  const encryptionKey = Buffer.from(encodedKey, "base64");
  if (!isUuid(orgId) || !isUuid(userId) || !isUuid(bindingId) ||
      encryptionKey.length !== 32 || encryptionKey.toString("base64") !== encodedKey) {
    throw new Error("Invalid local Gmail configuration");
  }
  const db = new pg.Pool({ connectionString: databaseUrl.toString(), max: 4, connectionTimeoutMillis: 5000 });
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  db.on("error", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const { rowCount } = await db.query(
      "select 1 from memberships where org_id = $1 and user_id = $2 and role = 'admin'", [orgId, userId],
    );
    if (rowCount !== 1) throw new Error("Local Gmail operator is not authorized");
    const operator = { userId, sessionId: randomUUID() };
    const pilot = new GmailReadOnlyPilot(db, {
      operator, binding: { orgId, bindingId, email: mailboxAddress }, clientId, clientSecret, encryptionKey,
    }, {
      mailboxAddress, knownThreads: [], projects: [],
    }, googleGmailAccountTransport(globalThis.fetch));
    if (action === "connect") {
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(5 * 60_000)]);
      await connectLocalGmail(() => pilot.begin(operator),
        (request) => pilot.callback(operator, request, signal), openLocalBrowser, signal);
      console.log("Gmail test mailbox connected. No message metadata was read.");
    } else {
      console.log(`Gmail local disconnect: ${await pilot.disconnect(operator)}.`);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await db.end();
  }
}

main().catch(() => {
  console.error("Local Gmail action did not complete. Check protected configuration and account consent; no provider details were logged.");
  process.exitCode = 1;
});
