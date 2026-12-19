import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import {
  PILOT_SESSION_TTL_MS, PilotSignInError, issuePilotPairingCode, pilotSignInConfig, prunePilotSignIn,
  redeemPilotPairingCode, resolvePilotSession, revokePilotSession,
} from "../../src/server/auth/pilot-signin";
import { listLocalIdentities } from "../../src/server/auth/session";
import { getPool } from "../../src/server/db/pool";
import { liveActionPolicy } from "../../src/server/gc-intake/live-local";

/**
 * The module validates the configured pilot database URL, but these fixtures live in the disposable
 * test database: every function here takes the pool explicitly.
 */
const pilotUrl = "postgres://pier:pier_local_only@127.0.0.1:32778/pier_gmail_local";
const configFor = (orgId: string, bindingId: string, mailboxAddress: string) => pilotSignInConfig({
  DATABASE_URL: pilotUrl,
  PIER_GMAIL_ORG_ID: orgId,
  PIER_GMAIL_BINDING_ID: bindingId,
  PIER_GMAIL_MAILBOX_ADDRESS: mailboxAddress,
  PIER_PILOT_ORIGIN: "http://127.0.0.1:3202",
});

const created: Array<{ orgId: string; userId: string }> = [];

afterEach(async () => {
  const db = getPool();
  while (created.length) {
    const { orgId, userId } = created.pop()!;
    await db.query("delete from gc_gmail_readonly_accounts where org_id = $1", [orgId]);
    await db.query("delete from memberships where org_id = $1", [orgId]);
    await db.query("delete from users where id = $1", [userId]);
    await db.query("delete from orgs where id = $1", [orgId]);
  }
});

/** A non-synthetic admin who owns one Gmail binding, exactly like the Summit pilot owner. */
async function pilotFixture() {
  const db = getPool();
  const orgId = randomUUID();
  const userId = randomUUID();
  const bindingId = randomUUID();
  const mailboxAddress = `pilot-${bindingId.slice(0, 8)}@example.invalid`;
  created.push({ orgId, userId });
  await db.query("insert into orgs (id, name) values ($1, 'Summit pilot fixture')", [orgId]);
  await db.query("insert into users (id, email, display_name, is_synthetic) values ($1, $2, 'Pilot Owner', false)",
    [userId, mailboxAddress]);
  await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [orgId, userId]);
  await db.query(
    `insert into gc_gmail_readonly_accounts
       (org_id, binding_id, user_id, provider_subject, mailbox_address, sealed_refresh_token, history_id)
     values ($1, $2, $3, 'subject', $4, $5, '1')`,
    [orgId, bindingId, userId, mailboxAddress, "x".repeat(64)],
  );
  return { orgId, userId, bindingId, mailboxAddress, config: configFor(orgId, bindingId, mailboxAddress) };
}

const sessionCount = async (orgId: string) =>
  (await getPool().query<{ n: number }>("select count(*)::int as n from gc_pilot_sessions where org_id = $1", [orgId]))
    .rows[0]!.n;

it("signs the exact non-synthetic binding owner in and re-checks identity on every read", async () => {
  const pilot = await pilotFixture();
  const pairing = await issuePilotPairingCode(getPool(), pilot.config);
  expect(pairing.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);

  const token = await redeemPilotPairingCode(getPool(), pilot.config, pairing.code);
  const actor = await resolvePilotSession(getPool(), pilot.config, token);
  expect(actor).toEqual({
    userId: pilot.userId, orgId: pilot.orgId, role: "admin", displayName: "Pilot Owner", orgName: "Summit pilot fixture",
  });
  // The token is short-lived and its digest, never the token, is stored.
  const stored = await getPool().query<{ token_sha256: string }>(
    "select token_sha256 from gc_pilot_sessions where org_id = $1", [pilot.orgId]);
  expect(stored.rows[0]!.token_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(stored.rows[0]!.token_sha256).not.toBe(token);
  expect(PILOT_SESSION_TTL_MS).toBeLessThanOrEqual(12 * 60 * 60_000);
});

it("consumes a pairing code once and refuses a replay", async () => {
  const pilot = await pilotFixture();
  const pairing = await issuePilotPairingCode(getPool(), pilot.config);
  await redeemPilotPairingCode(getPool(), pilot.config, pairing.code);
  await expect(redeemPilotPairingCode(getPool(), pilot.config, pairing.code)).rejects.toBeInstanceOf(PilotSignInError);
  expect(await sessionCount(pilot.orgId)).toBe(1);
});

it("lets exactly one concurrent redemption win", async () => {
  const pilot = await pilotFixture();
  const pairing = await issuePilotPairingCode(getPool(), pilot.config);
  const results = await Promise.allSettled([
    redeemPilotPairingCode(getPool(), pilot.config, pairing.code),
    redeemPilotPairingCode(getPool(), pilot.config, pairing.code),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(await sessionCount(pilot.orgId)).toBe(1);
});

it("refuses an expired or superseded code", async () => {
  const pilot = await pilotFixture();
  const first = await issuePilotPairingCode(getPool(), pilot.config);
  const second = await issuePilotPairingCode(getPool(), pilot.config);
  await expect(redeemPilotPairingCode(getPool(), pilot.config, first.code)).rejects.toBeInstanceOf(PilotSignInError);
  await getPool().query(
    `update gc_pilot_pairing_codes set created_at = clock_timestamp() - interval '1 hour',
       expires_at = clock_timestamp() - interval '1 minute' where org_id = $1`, [pilot.orgId]);
  await expect(redeemPilotPairingCode(getPool(), pilot.config, second.code)).rejects.toBeInstanceOf(PilotSignInError);
  await prunePilotSignIn(getPool());
  const { rows } = await getPool().query("select id from gc_pilot_pairing_codes where org_id = $1", [pilot.orgId]);
  expect(rows).toEqual([]);
});

it("authenticates by the code against the current binding, not by an email or the loopback alone", async () => {
  const pilot = await pilotFixture();
  const pairing = await issuePilotPairingCode(getPool(), pilot.config);
  const otherBinding = configFor(pilot.orgId, randomUUID(), pilot.mailboxAddress);
  const otherMailbox = configFor(pilot.orgId, pilot.bindingId, "someone-else@example.invalid");
  const otherTenant = configFor(randomUUID(), pilot.bindingId, pilot.mailboxAddress);
  for (const wrong of [otherBinding, otherMailbox, otherTenant]) {
    await expect(redeemPilotPairingCode(getPool(), wrong, pairing.code)).rejects.toBeInstanceOf(PilotSignInError);
  }
  expect(await sessionCount(pilot.orgId)).toBe(0);
  await expect(redeemPilotPairingCode(getPool(), pilot.config, "AAAAA-AAAAA-AAAAA-AAAAA"))
    .rejects.toBeInstanceOf(PilotSignInError);
  await expect(redeemPilotPairingCode(getPool(), pilot.config, "not a code")).rejects.toBeInstanceOf(PilotSignInError);
});

it("fails closed when the owner loses admin, the mailbox changes or the binding is removed", async () => {
  const pilot = await pilotFixture();
  const token = await redeemPilotPairingCode(getPool(), pilot.config,
    (await issuePilotPairingCode(getPool(), pilot.config)).code);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).not.toBeNull();

  const pending = await issuePilotPairingCode(getPool(), pilot.config);
  await getPool().query("update memberships set role = 'buyer' where org_id = $1 and user_id = $2",
    [pilot.orgId, pilot.userId]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).toBeNull();
  await expect(redeemPilotPairingCode(getPool(), pilot.config, pending.code)).rejects.toBeInstanceOf(PilotSignInError);
  await expect(issuePilotPairingCode(getPool(), pilot.config)).rejects.toBeInstanceOf(PilotSignInError);

  await getPool().query("update memberships set role = 'admin' where org_id = $1 and user_id = $2",
    [pilot.orgId, pilot.userId]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).not.toBeNull();
  await getPool().query("update gc_gmail_readonly_accounts set mailbox_address = $2 where org_id = $1",
    [pilot.orgId, "rebound@example.invalid"]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).toBeNull();

  await getPool().query("update gc_gmail_readonly_accounts set mailbox_address = $2 where org_id = $1",
    [pilot.orgId, pilot.mailboxAddress]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).not.toBeNull();
  await getPool().query("delete from gc_gmail_readonly_accounts where org_id = $1", [pilot.orgId]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).toBeNull();
});

it("refuses an absent, malformed, expired or revoked session", async () => {
  const pilot = await pilotFixture();
  const token = await redeemPilotPairingCode(getPool(), pilot.config,
    (await issuePilotPairingCode(getPool(), pilot.config)).code);
  expect(await resolvePilotSession(getPool(), pilot.config, "")).toBeNull();
  expect(await resolvePilotSession(getPool(), pilot.config, "short")).toBeNull();
  expect(await resolvePilotSession(getPool(), pilot.config, `${token}A`)).toBeNull();
  expect(await resolvePilotSession(getPool(), configFor(pilot.orgId, randomUUID(), pilot.mailboxAddress), token))
    .toBeNull();

  await getPool().query(
    `update gc_pilot_sessions set created_at = clock_timestamp() - interval '9 hours',
       expires_at = clock_timestamp() - interval '1 hour' where org_id = $1`, [pilot.orgId]);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).toBeNull();

  const second = await redeemPilotPairingCode(getPool(), pilot.config,
    (await issuePilotPairingCode(getPool(), pilot.config)).code);
  expect(await resolvePilotSession(getPool(), pilot.config, second)).not.toBeNull();
  await revokePilotSession(getPool(), pilot.config, second);
  expect(await resolvePilotSession(getPool(), pilot.config, second)).toBeNull();
});

it("leaves the synthetic picker, its cookie and every provider gate untouched", async () => {
  const pilot = await pilotFixture();
  const identities = await listLocalIdentities();
  expect(identities.length).toBeGreaterThan(0);
  expect(identities.some((identity) => identity.userId === pilot.userId)).toBe(false);

  const gates = "PIER_GMAIL_LOCAL_ENABLE,PIER_GMAIL_LIVE_TEST,PIER_GMAIL_READ_ENABLE,PIER_GMAIL_SEND_ENABLE," +
    "PIER_GMAIL_MODEL_ENABLE,PIER_GMAIL_ATTACHMENT_ENABLE,ANTHROPIC_API_KEY,PIER_ANTHROPIC_PRICING_CONFIRMED";
  const snapshot = () => gates.split(",").map((name) => process.env[name]);
  const before = snapshot();
  const off = liveActionPolicy({});
  const env = { PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1" };
  const policyBefore = liveActionPolicy(env);

  const token = await redeemPilotPairingCode(getPool(), pilot.config,
    (await issuePilotPairingCode(getPool(), pilot.config)).code);
  expect(await resolvePilotSession(getPool(), pilot.config, token)).not.toBeNull();

  expect(snapshot()).toEqual(before);
  expect(off).toMatchObject({ approve: false, send: false, read: false, interpret: false, attachments: false });
  expect(liveActionPolicy(env)).toEqual(policyBefore);
  expect(policyBefore).toMatchObject({ approve: true, send: false, read: false, interpret: false });
});
