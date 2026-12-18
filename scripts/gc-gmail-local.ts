import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import pg from "pg";
import { z } from "zod";
import { isUuid } from "../src/server/db/pool";
import { GmailReadOnlyPilot } from "../src/server/gc-intake/gmail-readonly-pilot";
import { googleGmailAccountTransport, googleGmailMetadataTransport } from "../src/server/mail/gmail-google-transport";
import { connectLocalGmail } from "../src/server/mail/gmail-local-control";
import { requireGmailRetentionHealthy } from "../src/server/mail/gmail-pilot-retention";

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

const reviewPolicy = z.array(z.object({
  projectId: z.uuid(),
  jobIds: z.array(z.string().trim().min(2).max(64)).min(1).max(20),
  subjectPhrases: z.array(z.string().trim().min(3).max(128)).min(1).max(20),
}).strict()).min(1).max(20);

async function loadReviewPolicy(db: pg.Pool, orgId: string) {
  const file = await open(required("PIER_GMAIL_POLICY_FILE"), "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 1 || info.size > 16384) {
      throw new Error("Local Gmail policy is not a protected bounded file");
    }
    const text = Buffer.alloc(16_385);
    const { bytesRead } = await file.read(text, 0, text.length, 0);
    if (bytesRead !== info.size) throw new Error("Local Gmail policy changed while reading");
    const projects = reviewPolicy.parse(JSON.parse(text.subarray(0, bytesRead).toString("utf8")));
    const ids = [...new Set(projects.map(({ projectId }) => projectId))];
    const { rowCount } = await db.query("select id from projects where org_id = $1 and id = any($2::uuid[])", [orgId, ids]);
    if (rowCount !== projects.length) throw new Error("Local Gmail project policy is not scoped to the binding tenant");
    return projects.map((project) => ({ ...project, expectedSenders: [] }));
  } finally {
    await file.close();
  }
}

async function main() {
  const action = process.argv[2];
  if (process.platform !== "darwin" || process.argv.length !== 3 || process.env.PIER_GMAIL_LOCAL_ENABLE !== "1" ||
      (action !== "connect" && action !== "disconnect" && action !== "poll") ||
      (action === "poll" && process.env.PIER_GMAIL_READ_ENABLE !== "1")) {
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
  const db = new pg.Pool({
    connectionString: databaseUrl.toString(), max: 4, connectionTimeoutMillis: 5000, statement_timeout: 5000,
  });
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
    const projects = action === "poll" ? await loadReviewPolicy(db, orgId) : [];
    const transport = action === "poll"
      ? googleGmailMetadataTransport(globalThis.fetch, async () => {
        if (stopped.signal.aborted) throw new Error("Gmail metadata polling stopped");
        await requireGmailRetentionHealthy(db);
      })
      : googleGmailAccountTransport(globalThis.fetch);
    const operator = { userId, sessionId: randomUUID() };
    const pilot = new GmailReadOnlyPilot(db, {
      operator, binding: { orgId, bindingId, email: mailboxAddress }, clientId, clientSecret, encryptionKey,
    }, {
      mailboxAddress, knownThreads: [], projects, excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
    }, transport);
    if (action === "connect") {
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(5 * 60_000)]);
      await connectLocalGmail(() => pilot.begin(operator),
        (request) => pilot.callback(operator, request, signal), openLocalBrowser, signal);
      console.log("Gmail test mailbox connected. No message metadata was read.");
    } else if (action === "disconnect") {
      console.log(`Gmail local disconnect: ${await pilot.disconnect(operator)}.`);
    } else {
      const result = await pilot.pollRetained(operator);
      console.log(`Gmail supervised metadata poll: ${result}.`);
      if (result !== "advanced") process.exitCode = 1;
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
