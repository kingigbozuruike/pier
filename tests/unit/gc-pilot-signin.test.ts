import { describe, expect, it } from "vitest";
import {
  PILOT_SESSION_ADAPTER, PILOT_SESSION_COOKIE, normalizePairingCode, pilotRequestAllowed, pilotSignInConfig,
} from "../../src/server/auth/pilot-signin";
import { ConfigError, loadConfig } from "../../src/server/config";

const orgId = "00000000-0000-4000-a000-000000000001";
const bindingId = "11111111-1111-4111-8111-111111111111";
const base = {
  DATABASE_URL: "postgres://pier:pier_local_only@127.0.0.1:32778/pier_gmail_local",
  PIER_GMAIL_ORG_ID: orgId,
  PIER_GMAIL_BINDING_ID: bindingId,
  PIER_GMAIL_MAILBOX_ADDRESS: "pilot-owner@example.invalid",
  PIER_PILOT_ORIGIN: "http://127.0.0.1:3202",
};

const headers = (values: Record<string, string | null>) => (name: string) => values[name] ?? null;

describe("pilot sign-in configuration", () => {
  it("accepts exactly the loopback pilot origin and pilot database", () => {
    const config = pilotSignInConfig(base);
    expect(config).toEqual({
      orgId, bindingId, mailboxAddress: "pilot-owner@example.invalid",
      origin: "http://127.0.0.1:3202", host: "127.0.0.1:3202", databaseUrl: base.DATABASE_URL,
    });
  });

  it.each([
    "http://localhost:3202",
    "https://127.0.0.1:3202",
    "http://127.0.0.1:3202/",
    "http://127.0.0.1:3202/pilot",
    "http://127.0.0.1:3202?x=1",
    "http://192.168.1.10:3202",
    "http://127.0.0.1:0",
    "http://127.0.0.1:70000",
    "",
  ])("refuses the origin %j", (origin) => {
    expect(() => pilotSignInConfig({ ...base, PIER_PILOT_ORIGIN: origin })).toThrow(ConfigError);
  });

  it("refuses a product, remote or non-pilot database", () => {
    for (const url of [
      "postgres://pier:pier_local_only@127.0.0.1:54329/pier_dev",
      "postgres://pier:pier_local_only@127.0.0.1:32778/pier_gmail_local?sslmode=disable",
      "postgres://pier:pier_local_only@127.0.0.1:32778/pier_gmail_local#frag",
      "postgres://pier:pier_local_only@db.example.invalid:5432/pier_gmail_local",
    ]) {
      expect(() => pilotSignInConfig({ ...base, DATABASE_URL: url })).toThrow(/dedicated loopback pilot database/);
    }
  });

  it("refuses an incomplete or malformed binding", () => {
    expect(() => pilotSignInConfig({ ...base, PIER_GMAIL_ORG_ID: "org" })).toThrow(/tenant UUID/);
    expect(() => pilotSignInConfig({ ...base, PIER_GMAIL_BINDING_ID: "" })).toThrow(/binding UUID/);
    expect(() => pilotSignInConfig({ ...base, PIER_GMAIL_MAILBOX_ADDRESS: "not-an-address" })).toThrow(/email address/);
  });

  it("keeps the pilot session and synthetic cookies separate", () => {
    expect(PILOT_SESSION_COOKIE).toBe("pier_pilot_session");
    expect(PILOT_SESSION_COOKIE).not.toBe("pier_local_identity");
  });

  it("is a local-only adapter that deployed mode refuses", () => {
    expect(loadConfig({ ...base, PIER_MODE: "local", PIER_SESSION_ADAPTER: PILOT_SESSION_ADAPTER }).sessionAdapter)
      .toBe("local-pilot");
    expect(() => loadConfig({ ...base, PIER_MODE: "deployed", PIER_SESSION_ADAPTER: "local-pilot",
      PIER_STORAGE_ADAPTER: "local-file" })).toThrow(/session adapter "local-pilot" is local-only/);
    expect(() => loadConfig({ ...base, PIER_SESSION_ADAPTER: "local-pilot" })).toThrow(ConfigError);
  });
});

describe("pilot request origin", () => {
  const config = pilotSignInConfig(base);

  it("accepts a same-origin navigation or form post on the configured host", () => {
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202" }))).toBe(true);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", origin: "http://127.0.0.1:3202",
      "sec-fetch-site": "same-origin" }))).toBe(true);
  });

  it("accepts the loopback host and scheme repeated in forwarded headers", () => {
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", "x-forwarded-host": "127.0.0.1:3202",
      "x-forwarded-proto": "http" }))).toBe(true);
  });

  it("refuses another host, another origin, a cross-site post or a rewritten forward", () => {
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3200", origin: "http://127.0.0.1:3200" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "localhost:3202" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", origin: "https://127.0.0.1:3202" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", origin: "http://evil.example" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", "sec-fetch-site": "cross-site" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", "x-forwarded-host": "pier.example" }))).toBe(false);
    expect(pilotRequestAllowed(config, headers({ host: "127.0.0.1:3202", "x-forwarded-proto": "https" }))).toBe(false);
  });
});

describe("pairing code normalization", () => {
  it("accepts the displayed groups in any case, with spaces or dashes", () => {
    expect(normalizePairingCode("ABCDE-FGHJK-MNPQR-STVWX")).toBe("ABCDEFGHJKMNPQRSTVWX");
    expect(normalizePairingCode("  abcde fghjk mnpqr stvwx  ")).toBe("ABCDEFGHJKMNPQRSTVWX");
  });

  it("refuses wrong lengths, ambiguous letters and oversized input", () => {
    expect(normalizePairingCode("ABCDE-FGHJK-MNPQR-STVW")).toBeNull();
    expect(normalizePairingCode("ABCDE-FGHJK-MNPQR-STVWXY")).toBeNull();
    expect(normalizePairingCode("ABCDE-FGHJI-MNPQR-STVWX")).toBeNull();
    expect(normalizePairingCode("ABCDE-FGHJO-MNPQR-STVWX")).toBeNull();
    expect(normalizePairingCode(`${"A".repeat(20)}-${"B".repeat(20)}`)).toBeNull();
    expect(normalizePairingCode("")).toBeNull();
  });
});
