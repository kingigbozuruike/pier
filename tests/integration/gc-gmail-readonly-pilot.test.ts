import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getPool } from "../../src/server/db/pool";
import { GmailReadOnlyPilot } from "../../src/server/gc-intake/gmail-readonly-pilot";
import { gmailRedirectUri, type GmailProviderRequest } from "../../src/server/mail/gmail-readonly";
import { PostgresGmailVault, purgeGmailRetention } from "../../src/server/mail/gmail-vault";
import { avery, jordan, ORG_A, PROJECT_A } from "./helpers";

const mailbox = "connected@example.invalid";
const subject = "fixture-verified-account";
const operator = { userId: avery.userId, sessionId: "local-fixture-session" };
const fixtureGrant = {
  access_token: "fixture-access-token",
  refresh_token: "fixture-refresh-token",
  token_type: "Bearer",
  scope: "openid email https://www.googleapis.com/auth/gmail.readonly",
};
const policy = {
  mailboxAddress: mailbox,
  knownThreads: [{ projectId: PROJECT_A, threadId: "known", sender: "trade@example.invalid", referenceIds: ["<approved@fixture.invalid>"] }],
  projects: [{ projectId: PROJECT_A, jobIds: ["GC-123"], expectedSenders: ["trade@example.invalid"], subjectPhrases: ["Harbor steel"] }],
};

function fixture() {
  const config = {
    operator, binding: { orgId: ORG_A, bindingId: randomUUID(), email: mailbox },
    clientId: "fixture-client", clientSecret: "fixture-client-secret", encryptionKey: randomBytes(32),
  };
  const request = vi.fn<GmailProviderRequest>().mockRejectedValue(new Error("Unexpected request"));
  const db = getPool();
  const makePilot = () => new GmailReadOnlyPilot(db, config, policy, request);
  const pilot = makePilot();
  const callback = () => new Request(`${gmailRedirectUri}?${new URLSearchParams({
    state: pilot.begin(operator).searchParams.get("state")!,
    code: "fixture-authorization-code",
  })}`);
  const connect = async () => {
    request.mockResolvedValueOnce(Response.json(fixtureGrant))
      .mockResolvedValueOnce(Response.json({ sub: subject, email: mailbox, email_verified: true }))
      .mockResolvedValueOnce(Response.json({ emailAddress: mailbox, historyId: "100" }));
    return pilot.callback(operator, callback());
  };
  return { db, config, request, pilot, makePilot, callback, connect };
}

const historyResponse = () => Response.json({
  historyId: "150",
  history: [{ messagesAdded: [
    { message: { id: "newcandidate", threadId: "new" } },
    { message: { id: "knownreply", threadId: "known" } },
    { message: { id: "excluded", threadId: "elsewhere" } },
  ] }],
});

const message = (id: string, threadId: string, from: string, subjectLine: string, ref?: string) => Response.json({
  id, threadId, payload: { headers: [
    { name: "From", value: from }, { name: "To", value: mailbox }, { name: "Subject", value: subjectLine },
    { name: "Authentication-Results", value: "untrusted claimed origin" },
    ...(ref ? [{ name: "In-Reply-To", value: ref }] : []),
  ] },
});

describe("Gmail read-only pilot with mock provider and durable vault", () => {
  it("rejects wrong origin, repeated params, replay, and account mismatch without leaking codes or tokens", async () => {
    const { pilot, callback, request, db, config } = fixture();
    const prepared = callback();
    const hostile = new URL(prepared.url);
    hostile.port = "3101";
    expect((await pilot.callback(operator, new Request(hostile))).status).toBe(400);
    expect((await pilot.callback(operator, new Request(`${prepared.url}&code=duplicate`))).status).toBe(400);
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json(fixtureGrant))
      .mockResolvedValueOnce(Response.json({ sub: subject, email: "wrong@example.invalid", email_verified: true }));
    const failed = await pilot.callback(operator, prepared);
    expect(failed.status).toBe(410);
    expect(failed.headers.get("Cache-Control")).toBe("no-store");
    expect(failed.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await failed.text()).not.toMatch(/fixture-|wrong@/);
    expect((await pilot.callback(operator, prepared)).status).toBe(400);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await new PostgresGmailVault(db, avery.userId).get(config.binding)).toBeNull();
  });

  it("makes only a state-matched denial or a consumed-state provider failure terminal", async () => {
    const { pilot, callback, request, db, config } = fixture();
    const first = new URL(callback().url);
    const denial = new URL(first);
    denial.searchParams.delete("code");
    denial.searchParams.set("error", "access_denied");
    const stray = new URL(denial);
    stray.searchParams.set("state", "unrelated");
    expect((await pilot.callback(operator, new Request(stray))).status).toBe(400);
    expect((await pilot.callback(operator, new Request(`${denial}&error=access_denied`))).status).toBe(400);
    expect((await pilot.callback(operator, new Request(denial))).status).toBe(410);
    expect((await pilot.callback(operator, new Request(first))).status).toBe(400);
    expect(request).not.toHaveBeenCalled();

    const next = callback();
    request.mockResolvedValueOnce(new Response("private error body", { status: 503 }));
    const failed = await pilot.callback(operator, next);
    expect(failed.status).toBe(410);
    expect(await failed.text()).not.toContain("private error body");
    expect((await pilot.callback(operator, next)).status).toBe(400);
    expect(await new PostgresGmailVault(db, avery.userId).get(config.binding)).toBeNull();
  });

  it("stores the verified subject and ciphertext per user, then atomically clears marker/cursor before provider revoke", async () => {
    const { db, config, pilot, request, connect } = fixture();
    expect((await connect()).status).toBe(200);
    const vault = new PostgresGmailVault(db, avery.userId);
    const saved = await vault.get(config.binding);
    expect(saved).toEqual({ subject, sealedRefreshToken: expect.any(String), cursor: { historyId: "100" } });
    expect(JSON.stringify(saved)).not.toContain("fixture-refresh-token");
    expect(await new PostgresGmailVault(db, jordan.userId).get(config.binding)).toBeNull();
    expect(await new PostgresGmailVault(db, jordan.userId).disconnect(config.binding)).toBeNull();
    expect(await vault.advance(config.binding, { historyId: "wrong" }, { historyId: "105" })).toBe(false);
    const partial = { historyId: "100", resume: { count: 50, prefix: "a".repeat(64) } };
    expect(await vault.advance(config.binding, { historyId: "100" }, partial)).toBe(true);
    expect((await vault.get(config.binding))?.cursor).toEqual(partial);
    expect(await vault.advance(config.binding, { historyId: "100" }, { historyId: "110" })).toBe(false);
    await db.query(`insert into gc_gmail_admission_markers
      (org_id,binding_id,message_key,review_message_id,reason,expires_at)
      values ($1,$2,$3,'fixture-review','insufficient_signals',now() + interval '1 hour')`,
    [ORG_A, config.binding.bindingId, "1".repeat(64)]);
    request.mockImplementationOnce(async (url) => {
      expect(url.pathname).toBe("/revoke");
      expect(await vault.get(config.binding)).toBeNull();
      const markers = await db.query("select 1 from gc_gmail_admission_markers where binding_id = $1", [config.binding.bindingId]);
      expect(markers.rowCount).toBe(0);
      return new Response(null, { status: 200 });
    });
    await expect(pilot.disconnect(operator)).resolves.toBe("revoked");
  });

  it("replays a partial provider failure without a cursor or markers, then admits an unknown sender from independent metadata", async () => {
    const { db, config, pilot, request, connect, makePilot } = fixture();
    expect((await connect()).status).toBe(200);
    request.mockResolvedValueOnce(Response.json(fixtureGrant)).mockResolvedValueOnce(historyResponse())
      .mockResolvedValueOnce(message("newcandidate", "new", '"Unknown, Person" <other@example.invalid>', "GC-123 Harbor steel"))
      .mockRejectedValueOnce(new Error("Sensitive upstream provider diagnostic"));
    await expect(pilot.poll(operator)).rejects.toThrow(/^Gmail provider unavailable$/);
    const vault = new PostgresGmailVault(db, avery.userId);
    expect((await vault.get(config.binding))?.cursor).toEqual({ historyId: "100" });
    const markers = () => db.query(
      `select review_message_id, reason, ceil(extract(epoch from expires_at - now())/60)::int as minutes
       from gc_gmail_admission_markers where binding_id = $1 order by reason`, [config.binding.bindingId],
    );
    expect((await markers()).rowCount).toBe(0);

    request.mockClear();
    request.mockResolvedValueOnce(Response.json(fixtureGrant)).mockResolvedValueOnce(historyResponse())
      .mockResolvedValueOnce(message("newcandidate", "new", '"Unknown, Person" <other@example.invalid>', "GC-123 Harbor steel"))
      .mockResolvedValueOnce(message("knownreply", "known", "trade@example.invalid", "See attached", "<approved@fixture.invalid>"))
      .mockResolvedValueOnce(message("excluded", "elsewhere", "trade@example.invalid", "Private dinner"));
    await expect(makePilot().poll(operator)).resolves.toBe("advanced");
    expect((await vault.get(config.binding))?.cursor).toEqual({ historyId: "150" });
    expect((await markers()).rows).toEqual([
      { review_message_id: "newcandidate", reason: "project_candidate", minutes: 1440 },
      { review_message_id: null, reason: "unrelated", minutes: 60 },
      { review_message_id: "knownreply", reason: "unverified_sender", minutes: 1440 },
    ]);
    await db.query(
      "update gc_gmail_readonly_accounts set history_id = '100' where binding_id = $1",
      [config.binding.bindingId],
    );
    const markerExpiries = () => db.query(
      "select message_key, expires_at from gc_gmail_admission_markers where binding_id = $1 order by message_key",
      [config.binding.bindingId],
    );
    const committedMarkers = (await markerExpiries()).rows;
    request.mockResolvedValueOnce(Response.json(fixtureGrant)).mockResolvedValueOnce(historyResponse())
      .mockResolvedValueOnce(message("newcandidate", "new", '"Unknown, Person" <other@example.invalid>', "GC-123 Harbor steel"))
      .mockResolvedValueOnce(message("knownreply", "known", "trade@example.invalid", "See attached", "<approved@fixture.invalid>"))
      .mockResolvedValueOnce(message("excluded", "elsewhere", "trade@example.invalid", "Private dinner"));
    await expect(makePilot().poll(operator)).resolves.toBe("advanced");
    expect((await vault.get(config.binding))?.cursor).toEqual({ historyId: "150" });
    expect((await markerExpiries()).rows).toEqual(committedMarkers);
    expect(request.mock.calls[1]?.[0].searchParams.get("startHistoryId")).toBe("100");
    expect(request.mock.calls.slice(2, 5).every(([url]) =>
      url.pathname.startsWith("/gmail/v1/users/me/messages/") && url.searchParams.get("format") === "metadata",
    )).toBe(true);
    request.mockResolvedValueOnce(Response.json(fixtureGrant)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(makePilot().poll(operator)).resolves.toBe("rebaseline_required");
    expect((await vault.get(config.binding))?.cursor).toEqual({ historyId: "150" });

    await db.query("update gc_gmail_admission_markers set expires_at = now() where binding_id = $1 and reason = 'unrelated'",
      [config.binding.bindingId]);
    await purgeGmailRetention(db);
    expect((await markers()).rows.map((row) => row.reason)).toEqual(["project_candidate", "unverified_sender"]);
  });
});
