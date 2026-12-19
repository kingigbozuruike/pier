import { cookies, headers } from "next/headers";
import type { Actor } from "../actor";
import { ConfigError, getConfig } from "../config";
import { getPool, isUuid } from "../db/pool";
import { AppError } from "../errors";
import {
  PILOT_SESSION_ADAPTER, PILOT_SESSION_COOKIE, pilotRequestAllowed, pilotSignInConfig, resolvePilotSession,
  type PilotSignInConfig,
} from "./pilot-signin";

/**
 * Session provider contract. A hosted pilot plugs an approved provider in
 * here; nothing else in the app reads identity from the request.
 */
export interface SessionProvider {
  readonly kind: string;
  getActor(): Promise<Actor | null>;
}

export const LOCAL_IDENTITY_COOKIE = "pier_local_identity";

export interface LocalIdentity {
  userId: string;
  orgId: string;
  displayName: string;
  orgName: string;
  email: string;
}

/** Seeded synthetic users only. This is the whole "sign in" for local development. */
export async function listLocalIdentities(): Promise<LocalIdentity[]> {
  const { rows } = await getPool().query(
    `select u.id as user_id, u.display_name, u.email, o.id as org_id, o.name as org_name
       from users u
       join memberships m on m.user_id = u.id
       join orgs o on o.id = m.org_id
      where u.is_synthetic
      order by o.name, u.display_name`,
  );
  return rows.map((r) => ({
    userId: r.user_id,
    orgId: r.org_id,
    displayName: r.display_name,
    orgName: r.org_name,
    email: r.email,
  }));
}

async function loadActor(where: "id" | "email", value: string, orgId: string | null): Promise<Actor | null> {
  const { rows } = await getPool().query(
    `select u.id as user_id, u.display_name, m.org_id, m.role, o.name as org_name
       from users u
       join memberships m on m.user_id = u.id
       join orgs o on o.id = m.org_id
      where u.is_synthetic
        and ${where === "id" ? "u.id = $1" : "lower(u.email) = lower($1)"}
        and ($2::uuid is null or m.org_id = $2)
      order by m.created_at, m.org_id
      limit 1`,
    [value, orgId],
  );
  const r = rows[0];
  if (!r) return null;
  return { userId: r.user_id, orgId: r.org_id, role: r.role, displayName: r.display_name, orgName: r.org_name };
}

/**
 * Local-only provider. The identity is a seeded synthetic user chosen in the
 * dev switcher (validated against the database) or the configured default.
 */
class LocalSeededSessionProvider implements SessionProvider {
  readonly kind = "local-seeded";

  async getActor(): Promise<Actor | null> {
    const raw = (await cookies()).get(LOCAL_IDENTITY_COOKIE)?.value;
    if (raw) {
      const [userId, orgId] = raw.split(":");
      if (isUuid(userId) && isUuid(orgId)) {
        const actor = await loadActor("id", userId, orgId);
        if (actor) return actor;
      }
    }
    const email = getConfig().localUserEmail;
    return email ? loadActor("email", email, null) : null;
  }
}

/**
 * Dedicated local pilot provider. There is no default identity and no request-supplied one: the only
 * way in is a live session created by redeeming a pairing code, and every read re-checks the exact
 * binding owner, tenant, admin role and mailbox. The seeded picker and its cookie are not consulted.
 */
class LocalPilotSessionProvider implements SessionProvider {
  readonly kind = PILOT_SESSION_ADAPTER;

  constructor(private readonly config: PilotSignInConfig) {}

  async getActor(): Promise<Actor | null> {
    const requestHeaders = await headers();
    if (!pilotRequestAllowed(this.config, (name) => requestHeaders.get(name))) return null;
    const token = (await cookies()).get(PILOT_SESSION_COOKIE)?.value;
    return token ? resolvePilotSession(getPool(), this.config, token) : null;
  }
}

export function getSessionProvider(): SessionProvider {
  const config = getConfig();
  if (config.sessionAdapter === "local-seeded") {
    if (config.mode !== "local") throw new ConfigError("local-seeded sessions are local-only");
    return new LocalSeededSessionProvider();
  }
  if (config.sessionAdapter === PILOT_SESSION_ADAPTER) {
    if (config.mode !== "local") throw new ConfigError("local-pilot sessions are local-only");
    return new LocalPilotSessionProvider(pilotSignInConfig());
  }
  throw new ConfigError(`Unknown session adapter "${config.sessionAdapter}"`);
}

export async function requireActor(): Promise<Actor> {
  const actor = await getSessionProvider().getActor();
  if (!actor) throw new AppError("unauthenticated", "No signed-in buyer");
  return actor;
}
