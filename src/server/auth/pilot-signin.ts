import { createHash, randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import type { Actor } from "../actor";
import { ConfigError } from "../config";
import type { Db } from "../db/pool";
import { isUuid } from "../db/pool";

/**
 * Dedicated local pilot sign-in.
 *
 * The pilot browser session is established only by redeeming a short-lived, single-use pairing
 * code delivered through a protected local channel. The identity is never taken from the request
 * or from a configured email: it is the exact owner of the configured Gmail binding, re-checked
 * against the current tenant, admin membership, mailbox and binding on every request.
 *
 * Nothing in this module reads or writes a Gmail, model or send gate.
 */
export const PILOT_SESSION_ADAPTER = "local-pilot";
export const PILOT_SESSION_COOKIE = "pier_pilot_session";
export const PILOT_PAIRING_TTL_MS = 10 * 60_000;
export const PILOT_SESSION_TTL_MS = 8 * 60 * 60_000;

const pairingAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const pairingPattern = /^[0-9A-HJKMNP-TV-Z]{20}$/;
const sessionTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const loopbackOrigin = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const pilotDatabasePath = "/pier_gmail_local";

export const pilotSignInRefusal = "That pairing code is not valid or has expired. Ask the operator for a new one.";
export const pilotOriginRefusal = "Sign-in is only accepted from the configured loopback pilot address.";

export class PilotSignInError extends Error {}

export interface PilotSignInConfig {
  orgId: string;
  bindingId: string;
  mailboxAddress: string;
  origin: string;
  host: string;
  databaseUrl: string;
}

/** The pilot store is the dedicated loopback database, never the product database. */
export function isPilotDatabaseUrl(databaseUrl: string): boolean {
  try {
    const url = new URL(databaseUrl);
    return url.protocol === "postgres:" && url.hostname === "127.0.0.1" &&
      url.pathname === pilotDatabasePath && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/**
 * The pilot origin is an exact on-device loopback address: `http://127.0.0.1:<port>`, with no
 * path, query, fragment or credentials. A missing or non-pilot configuration fails closed.
 */
export function pilotSignInConfig(env: Record<string, string | undefined> = process.env): PilotSignInConfig {
  const read = (name: string) => env[name]?.trim() ?? "";
  const problems: string[] = [];
  const orgId = read("PIER_GMAIL_ORG_ID");
  const bindingId = read("PIER_GMAIL_BINDING_ID");
  const mailboxAddress = read("PIER_GMAIL_MAILBOX_ADDRESS");
  const origin = read("PIER_PILOT_ORIGIN");
  const databaseUrl = env.DATABASE_URL ?? "";
  if (!isUuid(orgId)) problems.push("PIER_GMAIL_ORG_ID must be a tenant UUID");
  if (!isUuid(bindingId)) problems.push("PIER_GMAIL_BINDING_ID must be a binding UUID");
  if (!z.email().safeParse(mailboxAddress).success) problems.push("PIER_GMAIL_MAILBOX_ADDRESS must be an email address");
  const match = loopbackOrigin.exec(origin);
  const port = match ? Number(match[1]) : 0;
  if (!match || port < 1 || port > 65535) problems.push("PIER_PILOT_ORIGIN must be http://127.0.0.1:<port>");
  if (!isPilotDatabaseUrl(databaseUrl)) problems.push("DATABASE_URL must be the dedicated loopback pilot database");
  if (problems.length > 0) throw new ConfigError(`Pilot sign-in is not configured: ${problems.join("; ")}`);
  return { orgId, bindingId, mailboxAddress, origin, host: `127.0.0.1:${port}`, databaseUrl };
}

/**
 * Host, origin and fetch metadata must all belong to the configured loopback pilot origin. A
 * forwarded request is refused unless it forwards exactly the configured host and scheme, so the
 * sign-in never runs behind a proxy that rewrites the address.
 */
export function pilotRequestAllowed(
  config: Pick<PilotSignInConfig, "origin" | "host">,
  header: (name: string) => string | null,
): boolean {
  if (header("host") !== config.host) return false;
  const forwardedHost = header("x-forwarded-host");
  if (forwardedHost !== null && forwardedHost !== config.host) return false;
  const forwardedProto = header("x-forwarded-proto");
  if (forwardedProto !== null && forwardedProto !== "http") return false;
  const origin = header("origin");
  if (origin !== null && origin !== config.origin) return false;
  const site = header("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return false;
  return true;
}

/** Strips presentation characters; anything outside the 20-character alphabet is refused. */
export function normalizePairingCode(input: string): string | null {
  if (input.length > 64) return null;
  const compact = input.trim().toUpperCase().replace(/[\s-]/g, "");
  return pairingPattern.test(compact) ? compact : null;
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function createPairingCode(): string {
  const chars = Array.from({ length: 20 }, () => pairingAlphabet[randomInt(pairingAlphabet.length)]);
  return [0, 5, 10, 15].map((start) => chars.slice(start, start + 5).join("")).join("-");
}

async function bindingOwner(db: Db, config: PilotSignInConfig): Promise<string | null> {
  const { rows } = await db.query<{ user_id: string }>(
    `select a.user_id
       from gc_gmail_readonly_accounts a
       join memberships m on m.org_id = a.org_id and m.user_id = a.user_id
       join users u on u.id = a.user_id
      where a.org_id = $1 and a.binding_id = $2 and lower(a.mailbox_address) = lower($3) and m.role = 'admin'`,
    [config.orgId, config.bindingId, config.mailboxAddress],
  );
  return rows[0]?.user_id ?? null;
}

export interface IssuedPairing {
  code: string;
  expiresAt: Date;
}

/**
 * Issues one pairing code for the exact current binding owner. Any earlier unconsumed code for the
 * same binding is superseded, so at most one code is live. The caller delivers the code through the
 * protected local channel and must never log or print it.
 */
export async function issuePilotPairingCode(db: Db, config: PilotSignInConfig): Promise<IssuedPairing> {
  const owner = await bindingOwner(db, config);
  if (!owner) throw new PilotSignInError("The pilot binding has no current admin owner.");
  await db.query("delete from gc_pilot_pairing_codes where expires_at <= clock_timestamp()");
  const code = createPairingCode();
  const expiresAt = new Date(Date.now() + PILOT_PAIRING_TTL_MS);
  const { rowCount } = await db.query(
    `with superseded as (
       update gc_pilot_pairing_codes set consumed_at = clock_timestamp()
        where org_id = $1 and binding_id = $2 and consumed_at is null
     )
     insert into gc_pilot_pairing_codes (org_id, binding_id, user_id, code_sha256, expires_at)
     values ($1, $2, $3, $4, $5)`,
    [config.orgId, config.bindingId, owner, digest(normalizePairingCode(code)!), expiresAt],
  );
  if (rowCount !== 1) throw new PilotSignInError("The pairing code could not be issued.");
  return { code, expiresAt };
}

/**
 * Redeems a pairing code once and returns the opaque session token. The code is consumed by a
 * single atomic update, so a replay or a concurrent second attempt creates no session.
 */
export async function redeemPilotPairingCode(db: Db, config: PilotSignInConfig, rawCode: string): Promise<string> {
  const code = normalizePairingCode(rawCode);
  if (!code) throw new PilotSignInError(pilotSignInRefusal);
  const owner = await bindingOwner(db, config);
  if (!owner) throw new PilotSignInError(pilotSignInRefusal);
  const consumed = await db.query(
    `update gc_pilot_pairing_codes set consumed_at = clock_timestamp()
      where code_sha256 = $1 and org_id = $2 and binding_id = $3 and user_id = $4
        and consumed_at is null and expires_at > clock_timestamp()
      returning id`,
    [digest(code), config.orgId, config.bindingId, owner],
  );
  if (consumed.rowCount !== 1) throw new PilotSignInError(pilotSignInRefusal);
  const token = randomBytes(32).toString("base64url");
  await db.query(
    `insert into gc_pilot_sessions (token_sha256, org_id, binding_id, user_id, expires_at)
     values ($1, $2, $3, $4, $5)`,
    [digest(token), config.orgId, config.bindingId, owner, new Date(Date.now() + PILOT_SESSION_TTL_MS)],
  );
  return token;
}

/**
 * Resolves a session token to the actor on every request: the session must be live, and its user
 * must still be the configured binding's owner, an admin in the tenant, and the current mailbox.
 */
export async function resolvePilotSession(db: Db, config: PilotSignInConfig, token: string): Promise<Actor | null> {
  if (!sessionTokenPattern.test(token)) return null;
  const { rows } = await db.query<{ user_id: string; display_name: string; org_name: string; role: Actor["role"] }>(
    `select u.id as user_id, u.display_name, o.name as org_name, m.role
       from gc_pilot_sessions s
       join gc_gmail_readonly_accounts a
         on a.org_id = s.org_id and a.binding_id = s.binding_id and a.user_id = s.user_id
        and lower(a.mailbox_address) = lower($4)
       join users u on u.id = s.user_id
       join memberships m on m.org_id = s.org_id and m.user_id = s.user_id
       join orgs o on o.id = s.org_id
      where s.token_sha256 = $1 and s.org_id = $2 and s.binding_id = $3
        and s.revoked_at is null and s.expires_at > clock_timestamp() and m.role = 'admin'
      limit 1`,
    [digest(token), config.orgId, config.bindingId, config.mailboxAddress],
  );
  const row = rows[0];
  if (!row) return null;
  return { userId: row.user_id, orgId: config.orgId, role: row.role, displayName: row.display_name, orgName: row.org_name };
}

export async function revokePilotSession(db: Db, config: PilotSignInConfig, token: string): Promise<void> {
  if (!sessionTokenPattern.test(token)) return;
  await db.query(
    `update gc_pilot_sessions set revoked_at = clock_timestamp()
      where token_sha256 = $1 and org_id = $2 and binding_id = $3 and revoked_at is null`,
    [digest(token), config.orgId, config.bindingId],
  );
}

export async function prunePilotSignIn(db: Db): Promise<void> {
  await db.query("delete from gc_pilot_pairing_codes where expires_at <= clock_timestamp()");
  await db.query("delete from gc_pilot_sessions where expires_at <= clock_timestamp()");
}
