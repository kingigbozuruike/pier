import type { Actor } from "../actor";
import { isPilotDatabaseUrl } from "../auth/pilot-signin";
import { getConfig } from "../config";
import { getPool } from "../db/pool";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { googleGmailLiveTestTransport } from "../mail/gmail-google-transport";
import { getObjectStore } from "../storage/object-store";
import type { LiveContext, LiveMailbox } from "./gmail-live-test";
import type { ProjectSignal } from "./gmail-admission";
import { GmailReadOnlyPilot } from "./gmail-readonly-pilot";
import { anthropicPricing } from "./model-interpretation";
import { readingEnabled } from "../project-intake/reading";
import { readPilotPolicy } from "./pilot-policy";
import type { TradeDirectoryContact } from "./trade-directory";
import { randomUUID } from "node:crypto";

export interface LiveLocalConfig {
  orgId: string;
  bindingId: string;
  mailboxAddress: string;
}

export interface LiveActionPolicy {
  approve: boolean;
  send: boolean;
  /** Reading retained text (a reply inspect) needs the metadata/read gate, exactly as the CLI does. */
  read: boolean;
  /** Recording a reply runs one metered model interpretation against the durable $6 ledger. */
  interpret: boolean;
  /** Reading the attachment parts of a retained message is a separate, explicit consent step. */
  attachments: boolean;
  /** With attachments on, the document reader classifies each one and proposes cited packages. */
  documents: boolean;
  documentsReason: string;
  reason: string;
  modelReason: string;
}

const read = (name: string) => process.env[name]?.trim() ?? "";

export function localLiveConfig(): LiveLocalConfig | null {
  const orgId = read("PIER_GMAIL_ORG_ID");
  const bindingId = read("PIER_GMAIL_BINDING_ID");
  const mailboxAddress = read("PIER_GMAIL_MAILBOX_ADDRESS");
  return orgId && bindingId && mailboxAddress ? { orgId, bindingId, mailboxAddress } : null;
}

/**
 * The offline mailbox: a fixture transport and a fixture model, for the browser run and the tests.
 * It is only ever on with the dedicated pilot database and an explicit flag, and with it on there is
 * no provider transport to call, so the gates it opens cannot reach a mailbox or a model.
 */
export function pilotOfflineEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PIER_PILOT_OFFLINE === "1" && getConfig().mode === "local" && pilotDatabaseConfigured();
}

async function offlineMailbox(db: ReturnType<typeof getPool>,
  binding: { orgId: string; bindingId: string }): Promise<LiveMailbox> {
  // The connected mailbox has a cleanup worker keeping its retention lease alive. An offline run has
  // nothing to sweep, so the run itself keeps the same lease fresh: the pilot store still refuses to
  // serve rows without one, and that check is not weakened for a fixture.
  await db.query(
    `insert into gc_gmail_retention_health (singleton, worker_id, healthy_at)
     values (true, '00000000-0000-4000-e000-000000000001', clock_timestamp())
     on conflict (singleton) do update set worker_id = excluded.worker_id, healthy_at = excluded.healthy_at`,
  );
  const dir = process.env.PIER_PILOT_FIXTURE_DIR?.trim() || ".pier-data/pilot-fixtures";
  const { loadOfflineFixture, offlinePilot } = await import("../live-pilot/offline-pilot");
  return offlinePilot(db, { dir: process.env.PIER_PILOT_OFFLINE_DIR?.trim() || ".pier-data/pilot-offline",
    fixture: await loadOfflineFixture(dir),
    mailboxAddress: localLiveConfig()?.mailboxAddress ?? "", binding });
}

/** The pilot store is a dedicated loopback database (`pier_gmail_local`), never the product database. */
export function pilotDatabaseConfigured(): boolean {
  return isPilotDatabaseUrl(getConfig().databaseUrl);
}

export function liveWorkspaceConfigured(): boolean {
  return getConfig().mode === "local" && pilotDatabaseConfigured() && localLiveConfig() !== null;
}

/**
 * Approval writes only the pilot row and needs the live-test gate. Sending additionally needs the
 * read gate (Sent-copy read-back), the send gate and the approved directory, which is the only source
 * of a recipient. Nothing else opens them.
 */
export function liveActionPolicy(env: Record<string, string | undefined> = process.env): LiveActionPolicy {
  const read = env.PIER_GMAIL_READ_ENABLE === "1";
  const attachments = read && env.PIER_GMAIL_ATTACHMENT_ENABLE === "1";
  const reader = readingEnabled(env);
  const interpret = env.PIER_GMAIL_MODEL_ENABLE === "1" && env.PIER_ANTHROPIC_PRICING_CONFIRMED === anthropicPricing
    && !!env.ANTHROPIC_API_KEY;
  const modelReason = interpret ? ""
    : "Recording a reply needs the model gate, the confirmed Anthropic pricing line and an API key.";
  // The offline mailbox answers from fixtures and never calls a provider, so the gates a fixture run
  // needs are the ones it can honestly open; nothing behind them can reach a mailbox or a model.
  if (pilotOfflineEnabled(env)) {
    return { approve: true, send: true, read: true, interpret: true, attachments: true, documents: true,
      documentsReason: "", reason: "", modelReason: "" };
  }
  if (env.PIER_GMAIL_LOCAL_ENABLE !== "1" || env.PIER_GMAIL_LIVE_TEST !== "1") {
    return { approve: false, send: false, read, interpret: false, attachments, documents: attachments && reader.enabled,
      documentsReason: reader.reason, modelReason,
      reason: "The local Gmail live-test gate is not enabled for this workspace." };
  }
  if (env.PIER_GMAIL_READ_ENABLE !== "1" || env.PIER_GMAIL_SEND_ENABLE !== "1" || !env.PIER_GMAIL_POLICY_FILE?.trim()) {
    return { approve: true, send: false, read, interpret, attachments, documents: attachments && reader.enabled,
      documentsReason: reader.reason,
      reason: "Approval is available, but a live send needs the read gate, the send gate and the protected trade "
        + "directory whose approved contacts are the only test recipients.",
      modelReason };
  }
  return { approve: true, send: true, read, interpret, attachments, documents: attachments && reader.enabled,
    documentsReason: reader.reason, reason: "", modelReason };
}

/**
 * The page's copy of the gates. A send that the environment would allow is still shown closed when the
 * protected directory cannot be read, with the read failure as the reason — the screen never offers a
 * send it would then refuse, and the operator sees why.
 */
export async function livePagePolicy(env: Record<string, string | undefined> = process.env): Promise<LiveActionPolicy> {
  const policy = liveActionPolicy(env);
  if (!policy.send) return policy;
  const { error } = await liveDirectory(env.PIER_GMAIL_POLICY_FILE?.trim() ?? "");
  return error ? { ...policy, send: false, reason: error } : policy;
}

/**
 * The approved trade directory comes only from the protected policy file. It never falls back to a
 * default contact or to "any address the mailbox can reach": an unreadable file leaves the directory
 * empty and a live send refuses.
 */
async function liveDirectory(path = read("PIER_GMAIL_POLICY_FILE")): Promise<{ directory: TradeDirectoryContact[]; error: string | null }> {
  if (!path) {
    return { directory: [], error: "The protected trade directory is not configured, so no test recipient is approved." };
  }
  try {
    return { directory: (await readPilotPolicy(path)).directory, error: null };
  } catch {
    return { directory: [], error: "The protected trade directory could not be read, so no test recipient is approved." };
  }
}

/**
 * One sentence for the page when the inbox has no project rule it can trust, or null when it has one.
 * A missing or unreadable protected policy leaves admission with no job id and no subject phrase, so
 * project mail is excluded before it can be listed — the page has to say that out loud.
 */
export async function liveProjectRuleNote(env: Record<string, string | undefined> = process.env) {
  const policyPath = env.PIER_GMAIL_POLICY_FILE?.trim() ?? "";
  if (!policyPath) return "The protected pilot policy is not configured.";
  try {
    await readPilotPolicy(policyPath);
    return null;
  } catch {
    return "The protected pilot policy could not be read.";
  }
}

/**
 * The project signals the protected policy names — its job ids and subject phrases — so the inbox can
 * tell project mail from everything else. Without them the mailbox has no project rule and admission
 * excludes a new project's email before the operator ever sees it; the page says so rather than
 * showing an empty inbox as if nothing had arrived.
 */
async function liveProjectSignals(projectId: string | null, path = read("PIER_GMAIL_POLICY_FILE")):
  Promise<{ projects: ProjectSignal[]; error: string | null }> {
  const fallback = [{ projectId: projectId ?? "00000000-0000-4000-8000-000000000000", jobIds: [],
    expectedSenders: [], subjectPhrases: [] }];
  if (!path) {
    return { projects: fallback, error: "No protected policy file is configured, so Pier has no project rule "
      + "to recognise project mail by." };
  }
  try {
    const policy = await readPilotPolicy(path);
    const projects = policy.projects.map((entry) => ({ projectId: entry.projectId, jobIds: entry.jobIds,
      expectedSenders: [], subjectPhrases: entry.subjectPhrases }));
    return { projects: projects.length ? projects : fallback, error: null };
  } catch {
    return { projects: fallback, error: "The protected policy file could not be read, so Pier has no project rule "
      + "to recognise project mail by." };
  }
}

/**
 * The Live Pilot reads the mailbox once for the whole binding, so it has no project of its own when it
 * starts: the signals it recognises project mail by are the ones the protected policy names, and the
 * project it creates is chosen by its own approval rather than by which screen asked.
 */
export async function createBindingLiveContext(actor: Actor): Promise<LiveContext> {
  return buildLiveContext(actor, null);
}

export async function createLiveContext(actor: Actor, projectId: string): Promise<LiveContext> {
  return buildLiveContext(actor, projectId);
}

async function buildLiveContext(actor: Actor, projectId: string | null): Promise<LiveContext> {
  // The same rule the manual workspace enforced, at the one place every live context is built: this
  // database and an admin of it.
  if (getConfig().mode !== "local" || actor.role !== "admin") throw new Error("The Gmail live workspace is not open to this account.");
  if (!liveWorkspaceConfigured()) throw new Error("The local Gmail live workspace is not configured for this database.");
  const config = localLiveConfig()!;
  if (config.orgId !== actor.orgId) throw new Error("The Gmail binding belongs to another tenant.");
  const db = getPool();
  const operator = { userId: actor.userId, sessionId: randomUUID() };
  const binding = { orgId: config.orgId, bindingId: config.bindingId, email: config.mailboxAddress };
  const ready = async () => { await requireGmailRetentionHealthy(db); };
  const signals = await liveProjectSignals(projectId);
  const policy = {
    mailboxAddress: config.mailboxAddress, excludedLabels: ["SPAM", "TRASH", "DRAFT", "SENT"], knownThreads: [],
    projects: signals.projects,
  };
  const pilot = pilotOfflineEnabled() ? await offlineMailbox(db, { orgId: binding.orgId, bindingId: binding.bindingId })
    : new GmailReadOnlyPilot(db,
    { operator, binding, ...gmailCredentials(), testSendGrant: true as const }, policy,
    googleGmailLiveTestTransport(globalThis.fetch, ready));
  const { directory, error } = await liveDirectory();
  const gates = liveActionPolicy();
  return { db, pilot, operator, binding, policy, ready, directory, directoryError: error, store: getObjectStore(),
    attachments: gates.attachments, documents: gates.documents, documentsReason: gates.documentsReason,
    policyError: signals.error,
    actor: { orgId: actor.orgId, userId: actor.userId, role: actor.role, displayName: actor.displayName, orgName: actor.orgName } };
}

/** The connected mailbox's own credentials; only the provider transport needs them. */
function gmailCredentials() {
  const clientId = read("PIER_GMAIL_CLIENT_ID");
  const clientSecret = read("PIER_GMAIL_CLIENT_SECRET");
  const encodedKey = read("PIER_GMAIL_TOKEN_ENCRYPTION_KEY");
  const encryptionKey = encodedKey ? Buffer.from(encodedKey, "base64") : Buffer.alloc(0);
  if (!clientId || !clientSecret || encryptionKey.length !== 32 || encryptionKey.toString("base64") !== encodedKey) {
    throw new Error("Live Gmail credentials are not configured.");
  }
  return { clientId, clientSecret, encryptionKey };
}
