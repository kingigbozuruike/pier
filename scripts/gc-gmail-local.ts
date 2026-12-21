import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { z } from "zod";
import { closePool, isUuid } from "../src/server/db/pool";
import {
  approveLiveInquiry, inspectLiveMessage, proposeLiveInquiry, recordLiveFollowupReply, recordLiveReply,
  reviewLiveFollowupReply, reviewLiveRegister, sendLiveInquiry,
  showLiveInquiry, type LiveContext,
} from "../src/server/gc-intake/gmail-live-test";
import { approveLiveFollowup, draftLiveFollowup, liveKnownThreads, sendLiveFollowup, showLiveFollowup } from "../src/server/gc-intake/gmail-live-followup";
import {
  acceptLiveFollowupForecast, acceptLiveForecastRevision, closeLiveFollowup, createLiveForecastBaseline,
  exportLiveFollowupRegisterCsv, exportLiveForecastCsv, showLiveFollowupAssessment, showLiveForecast,
} from "../src/server/gc-intake/gmail-live-forecast";
import { anthropicPricing } from "../src/server/gc-intake/model-interpretation";
import { anthropicMessages } from "../src/server/model/anthropic";
import { GmailReadOnlyPilot } from "../src/server/gc-intake/gmail-readonly-pilot";
import { recordInboxPage } from "../src/server/gc-intake/live-inbox";
import {
  googleGmailAccountTransport, googleGmailLiveTestTransport, googleGmailMetadataTransport,
} from "../src/server/mail/gmail-google-transport";
import { connectLocalGmail } from "../src/server/mail/gmail-local-control";
import { requireGmailRetentionHealthy } from "../src/server/mail/gmail-pilot-retention";
import { readPilotPolicy } from "../src/server/gc-intake/pilot-policy";
import { approvedAddresses } from "../src/server/gc-intake/trade-directory";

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

/**
 * The protected policy names the projects this run may read and the approved trade directory every
 * inquiry recipient comes from. The directory's addresses are the whole pilot allowlist.
 */
async function loadReviewPolicy(db: pg.Pool, orgId: string) {
  const policy = await readPilotPolicy(required("PIER_GMAIL_POLICY_FILE"));
  const ids = [...new Set(policy.projects.map(({ projectId }) => projectId))];
  const { rowCount } = await db.query("select id from projects where org_id = $1 and id = any($2::uuid[])", [orgId, ids]);
  if (rowCount !== ids.length) throw new Error("Local Gmail project policy is not scoped to the binding tenant");
  return policy;
}

const arity: Record<string, number> = {
  connect: 0, disconnect: 0, poll: 0, inspect: 1, propose: 5, approve: 2, send: 1, reply: 4, review: 2, show: 1,
  "forecast-baseline": 3, "forecast-accept": 4, "forecast-show": 1, "forecast-export": 1,
  "followup-draft": 5, "followup-approve": 2, "followup-send": 1, "followup-show": 1,
  "followup-reply": 4, "followup-review": 2, "followup-forecast": 4, "followup-assess": 1,
  "followup-close": 5, "followup-export": 1,
};
const live = new Set(["inspect", "propose", "approve", "send", "reply", "review", "show",
  "forecast-baseline", "forecast-accept", "forecast-show", "forecast-export",
  "followup-draft", "followup-approve", "followup-send", "followup-show",
  "followup-reply", "followup-review", "followup-forecast", "followup-assess", "followup-close", "followup-export"]);
const reads = new Set(["poll", "inspect", "propose", "send", "reply", "followup-send", "followup-reply"]);
const models = new Set(["propose", "reply", "followup-reply"]);

async function main() {
  const [action = "", ...args] = process.argv.slice(2);
  const liveTest = process.env.PIER_GMAIL_LIVE_TEST === "1";
  if (process.platform !== "darwin" || process.env.PIER_GMAIL_LOCAL_ENABLE !== "1" || arity[action] !== args.length ||
      (live.has(action) && !liveTest) || (reads.has(action) && process.env.PIER_GMAIL_READ_ENABLE !== "1") ||
      (models.has(action) && (process.env.PIER_GMAIL_MODEL_ENABLE !== "1" ||
        process.env.PIER_ANTHROPIC_PRICING_CONFIRMED !== anthropicPricing)) ||
      ((action === "send" || action === "followup-send") && process.env.PIER_GMAIL_SEND_ENABLE !== "1")) {
    throw new Error("Local Gmail action not enabled");
  }
  const databaseUrl = new URL(required("PIER_GMAIL_DATABASE_URL"));
  if (databaseUrl.protocol !== "postgres:" || databaseUrl.hostname !== "127.0.0.1" ||
      databaseUrl.pathname !== "/pier_gmail_local" || databaseUrl.search || databaseUrl.hash) {
    throw new Error("Gmail pilot requires its dedicated loopback database");
  }
  process.env.DATABASE_URL = databaseUrl.toString();
  process.env.PIER_MODE = "local";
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
    const { rows: [member] } = await db.query<{ name: string; org_name: string }>(
      `select u.display_name as name, o.name as org_name from memberships m join users u on u.id = m.user_id
         join orgs o on o.id = m.org_id where m.org_id = $1 and m.user_id = $2 and m.role = 'admin'`, [orgId, userId],
    );
    if (!member) throw new Error("Local Gmail operator is not authorized");
    const { projects: policyProjects, directory } = reads.has(action) ? await loadReviewPolicy(db, orgId)
      : { projects: [], directory: [] };
    // The admission signal expects a sender list; the pilot policy has none, so the filter stays empty.
    const projects = policyProjects.map((project) => ({ ...project, expectedSenders: [] }));
    const ready = async () => {
      if (stopped.signal.aborted) throw new Error("Gmail operation stopped");
      await requireGmailRetentionHealthy(db);
    };
    const transport = action === "connect" || action === "disconnect" ? googleGmailAccountTransport(globalThis.fetch)
      : liveTest ? googleGmailLiveTestTransport(globalThis.fetch, ready)
        : googleGmailMetadataTransport(globalThis.fetch, ready);
    const operator = { userId, sessionId: randomUUID() };
    const binding = { orgId, bindingId, email: mailboxAddress };
    const policy = {
      mailboxAddress, projects, excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"],
      knownThreads: liveTest && action === "poll" ? await liveKnownThreads(db, orgId, bindingId) : [],
    };
    const pilot = new GmailReadOnlyPilot(db, {
      operator, binding, clientId, clientSecret, encryptionKey, ...(liveTest ? { testSendGrant: true as const } : {}),
    }, policy, transport);
    const ctx: LiveContext = {
      db, pilot, operator, binding, policy, ready, directory,
      actor: { orgId, userId, role: "admin", displayName: member.name, orgName: member.org_name },
    };
    const model = () => ({ enabled: true as const, provider: anthropicMessages(required("ANTHROPIC_API_KEY")) });
    const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
    if (action === "connect") {
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(5 * 60_000)]);
      await connectLocalGmail(() => pilot.begin(operator),
        (request) => pilot.callback(operator, request, signal), openLocalBrowser, signal);
      console.log("Gmail test mailbox connected. No message metadata was read.");
    } else if (action === "disconnect") {
      console.log(`Gmail local disconnect: ${await pilot.disconnect(operator)}.`);
    } else if (action === "poll") {
      // The same poll the workspace page runs, including the operator-facing inbox rows, so a CLI check
      // never advances the cursor past a message the inbox would then never show.
      const result = await pilot.pollRetained(operator, {
        record: (db, page, parts) => recordInboxPage(db, { binding, ownerUserId: userId }, page, parts, policy),
      });
      console.log(`Gmail supervised metadata poll: ${result}.`);
      if (result !== "advanced") process.exitCode = 1;
    } else if (action === "inspect") {
      print(await inspectLiveMessage(ctx, args[0]!));
    } else if (action === "propose") {
      print(await proposeLiveInquiry(ctx, { messageId: args[0]!, projectId: args[1]!, packageCode: args[2]!,
        contactId: args[3]!, bodySha256: args[4]! }, model()));
    } else if (action === "approve") {
      await approveLiveInquiry(ctx, args[0]!, args[1]!);
      console.log("Exact inquiry approved. Nothing was sent.");
    } else if (action === "send") {
      print(await sendLiveInquiry(ctx, args[0]!, approvedAddresses(ctx.directory)));
    } else if (action === "reply") {
      print(await recordLiveReply(ctx, args[0]!, args[1]!,
        { counterpartSentMessageId: args[2]!, bodySha256: args[3]! }, model()));
    } else if (action === "review") {
      print(await reviewLiveRegister(ctx, args[0]!, args[1]!));
    } else if (action === "forecast-baseline") {
      print(await createLiveForecastBaseline(ctx, args[0]!, args[1]!, JSON.parse(await readFile(args[2]!, "utf8"))));
    } else if (action === "forecast-accept") {
      print(await acceptLiveForecastRevision(ctx, args[0]!, { registerSha256: args[1]!,
        priorRevisionId: args[2] === "none" ? null : args[2]!, reason: args[3]! }));
    } else if (action === "forecast-show") {
      print(await showLiveForecast(ctx, args[0]!));
    } else if (action === "followup-draft") {
      print(await draftLiveFollowup(ctx, args[0]!, { forecastRevisionId: args[1]!, objective: args[2]!, selection: args[3]!,
        bodyText: await readFile(args[4]!, "utf8") }));
    } else if (action === "followup-approve") {
      await approveLiveFollowup(ctx, args[0]!, args[1]!);
      console.log("Exact follow-up approved. Nothing was sent.");
    } else if (action === "followup-send") {
      print(await sendLiveFollowup(ctx, args[0]!, approvedAddresses(ctx.directory)));
    } else if (action === "followup-show") {
      print(await showLiveFollowup(ctx, args[0]!));
    } else if (action === "followup-reply") {
      print(await recordLiveFollowupReply(ctx, args[0]!, args[1]!,
        { counterpartSentMessageId: args[2]!, bodySha256: args[3]! }, model()));
    } else if (action === "followup-review") {
      print(await reviewLiveFollowupReply(ctx, args[0]!, args[1]!));
    } else if (action === "followup-forecast") {
      print(await acceptLiveFollowupForecast(ctx, args[0]!, { reviewedSha256: args[1]!, priorRevisionId: args[2]!, reason: args[3]! }));
    } else if (action === "followup-assess") {
      print(await showLiveFollowupAssessment(ctx, args[0]!));
    } else if (action === "followup-close") {
      print(await closeLiveFollowup(ctx, args[0]!, { forecastRevisionId: args[1]!, assessmentSha256: args[2]!,
        resolution: z.enum(["resolved", "unresolved"]).parse(args[3]), note: args[4]! }));
    } else if (action === "followup-export") {
      process.stdout.write(await exportLiveFollowupRegisterCsv(ctx, args[0]!));
    } else if (action === "forecast-export") {
      process.stdout.write(await exportLiveForecastCsv(ctx, args[0]!));
    } else {
      print(await showLiveInquiry(ctx, args[0]!));
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await db.end();
    await closePool();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error && /^(Follow-up|Inquiry has no reviewed|Forecast|Evidence was|A forecast|No forecast|Register is not reviewed|Reviewed register|Inquiry unavailable|Reply quarantined|Gmail send outcome is uncertain|Interpretation budget|Inquiry|A test inquiry|Proposal|Gmail message is not retained|Register|Attestation|Gmail send not submitted)/.test(error.message)
    ? ` ${error.message}` : "";
  const detail = error instanceof Error && "diagnostic" in error && typeof error.diagnostic === "string"
    ? ` [${error.diagnostic}]` : error instanceof Error ? ` [${error.constructor.name}${"code" in error && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? ` ${error.code}` : ""}]` : "";
  console.error(`Local Gmail action did not complete.${message}${detail} Check protected configuration and account consent; no provider details were logged.`);
  process.exitCode = 1;
});
