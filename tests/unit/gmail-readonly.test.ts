import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { googleGmailAccountTransport } from "../../src/server/mail/gmail-google-transport";
import { GmailReadOnlyConnector, gmailRedirectUri, type GmailReadOnlyVault } from "../../src/server/mail/gmail-readonly";

const binding = { orgId: "test-org", bindingId: "test-binding", subject: "fixture-subject", email: "pier@example.invalid" };
const operator = { userId: "fixture-admin", sessionId: "fixture-session" };
const read = "https://www.googleapis.com/auth/gmail.readonly";
const grant = { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", scope: `openid email ${read}` };
const config = { binding, operator, clientId: "fixture-client", clientSecret: "fixture-secret", encryptionKey: randomBytes(32) };

function setup() {
  let saved: Awaited<ReturnType<GmailReadOnlyVault["get"]>> = null;
  const vault = {
    get: vi.fn<GmailReadOnlyVault["get"]>(async () => saved && structuredClone(saved)),
    insert: vi.fn<GmailReadOnlyVault["insert"]>(async (_binding, account) => {
      if (saved) return false;
      saved = structuredClone(account);
      return true;
    }),
    advance: vi.fn<GmailReadOnlyVault["advance"]>(async (_binding, previous, next) => {
      if (!saved || JSON.stringify(saved.cursor) !== JSON.stringify(previous)) return false;
      saved.cursor = { ...next };
      return true;
    }),
    disconnect: vi.fn<GmailReadOnlyVault["disconnect"]>(async () => {
      const previous = saved;
      saved = null;
      return previous;
    }),
  };
  const request = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
    .mockRejectedValue(new Error("Unexpected network fixture call"));
  const connector = new GmailReadOnlyConnector(config, vault, request);
  const begin = () => connector.begin(operator);
  const provision = async () => {
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ sub: binding.subject, email: binding.email, email_verified: true }))
      .mockResolvedValueOnce(Response.json({ emailAddress: binding.email, historyId: "100" }));
    const url = begin();
    await connector.complete(operator, url.searchParams.get("state")!, "fixture-code");
    return url;
  };
  return { connector, request, vault, begin, provision };
}

describe("Gmail read-only connector boundary", () => {
  it("uses single-use state, an exact loopback redirect, PKCE, read-only scopes, and sealed storage", async () => {
    const { connector, request, vault, begin, provision } = setup();
    const start = begin();
    await expect(connector.complete({ ...operator, sessionId: "other" }, start.searchParams.get("state")!, "fixture-code"))
      .rejects.toThrow("session mismatch");
    await expect(connector.complete(operator, "wrong", "fixture-code")).rejects.toThrow("authorization");
    expect(request).not.toHaveBeenCalled();
    const url = await provision();
    expect(url.searchParams.get("redirect_uri")).toBe(gmailRedirectUri);
    expect(url.searchParams.get("scope")).toBe(`openid email ${read}`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const [, exchange] = request.mock.calls[0]!;
    const form = exchange.body as URLSearchParams;
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(url.searchParams.get("code_challenge"));
    expect(await vault.get(binding)).toEqual({ subject: binding.subject, sealedRefreshToken: expect.any(String), cursor: { historyId: "100" } });
    expect(JSON.stringify(await vault.get(binding))).not.toMatch(/fixture-(?:access|refresh|secret)/);
    await expect(connector.complete(operator, url.searchParams.get("state")!, "fixture-code")).rejects.toThrow("authorization");
    expect(request.mock.calls.map(([target]) => target.pathname)).toEqual(["/token", "/v1/userinfo", "/gmail/v1/users/me/profile"]);
  });

  it("rejects excess scopes, mismatched account subject, and mailbox mismatch before storing credentials", async () => {
    const { connector, request, vault, begin } = setup();
    const complete = () => connector.complete(operator, begin().searchParams.get("state")!, "fixture-code");
    request.mockResolvedValueOnce(Response.json({ ...grant, scope: `${grant.scope} https://www.googleapis.com/auth/gmail.send` }));
    await expect(complete()).rejects.toThrow("Unexpected Gmail grant");
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ sub: "wrong-subject", email: binding.email, email_verified: true }));
    await expect(complete()).rejects.toThrow("authorized binding");
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ sub: binding.subject, email: binding.email, email_verified: true }))
      .mockResolvedValueOnce(Response.json({ emailAddress: "other@example.invalid", historyId: "100" }));
    await expect(complete()).rejects.toThrow("mailbox address mismatch");
    expect(vault.insert).not.toHaveBeenCalled();
  });

  it("expires unused state and refuses to store a grant if local authorization is cancelled before persistence", async () => {
    const { connector, request, vault, begin } = setup();
    const state = begin().searchParams.get("state")!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
    try {
      await expect(connector.complete(operator, state, "fixture-code")).rejects.toThrow("expired");
    } finally {
      clock.mockRestore();
    }
    expect(request).not.toHaveBeenCalled();
    const cancellation = new AbortController();
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ sub: binding.subject, email: binding.email, email_verified: true }))
      .mockImplementationOnce(async () => {
        cancellation.abort();
        return Response.json({ emailAddress: binding.email, historyId: "100" });
      });
    await expect(connector.complete(operator, begin().searchParams.get("state")!, "fixture-code", cancellation.signal))
      .rejects.toThrow("cancelled");
    expect(vault.insert).not.toHaveBeenCalled();
  });

  it("halts on expired provider authorization without changing the cursor or revealing the error body", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockClear();
    request.mockResolvedValueOnce(new Response("private token diagnostic", { status: 401 }));
    const accept = vi.fn();
    await expect(connector.poll(operator, accept)).rejects.toThrow(/^Gmail provider response rejected$/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    expect(vault.advance).not.toHaveBeenCalled();
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "100" });
  });

  it("carries the provider's status through the real transport, and nothing of the error body", async () => {
    const { connector, request, provision } = setup();
    await provision();
    for (const status of [401, 403, 429, 503]) {
      request.mockClear();
      request.mockImplementationOnce((url, init) => googleGmailAccountTransport(
        async () => new Response(JSON.stringify({ error: { errors: [{ reason: "rateLimitExceeded", message: "private diagnostic" }] } }), { status }),
      )(url, init));
      const error = await connector.poll(operator, vi.fn()).then(() => null, (thrown: unknown) => thrown as Error);
      expect(error?.message).toBe("Gmail provider response rejected");
      expect(error).toMatchObject({ status });
      expect(Object.keys(error!)).toEqual(["status"]);
      expect(JSON.stringify(error)).not.toMatch(/private|rateLimit/);
    }
  });

  it("reports the grant as connected if cancellation arrives after insertion begins and that insertion commits", async () => {
    const { connector, request, vault, begin } = setup();
    const cancellation = new AbortController();
    let resolveStarted: () => void = () => undefined;
    let resolveDeferred: () => void = () => undefined;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const deferred = new Promise<void>((resolve) => { resolveDeferred = resolve; });
    const insert = vault.insert.getMockImplementation()!;
    vault.insert.mockImplementationOnce(async (owner, account) => {
      resolveStarted();
      await deferred;
      return insert(owner, account);
    });
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ sub: binding.subject, email: binding.email, email_verified: true }))
      .mockResolvedValueOnce(Response.json({ emailAddress: binding.email, historyId: "100" }));
    const complete = connector.complete(operator, begin().searchParams.get("state")!, "fixture-code", cancellation.signal);
    await started;
    cancellation.abort();
    expect(await vault.get(binding)).toBeNull();
    resolveDeferred();
    await expect(complete).resolves.toBeUndefined();
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "100" });
  });

  it("resumes from its baseline, retrieves selected metadata only, and advances after durable acceptance", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockClear();
    const row = { message: { id: "newid", threadId: "newthread" } };
    request.mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(Response.json({ historyId: "150", nextPageToken: "opaque", history: [{ messagesAdded: [row, row] }] }))
      .mockResolvedValueOnce(Response.json({
        ...row.message, raw: "must not surface", payload: { headers: [
          { name: "From", value: "sender@example.invalid" }, { name: "Authentication-Results", value: "untrusted" },
        ] },
      }));
    const accept = vi.fn(async () => { expect(vault.advance).not.toHaveBeenCalled(); });
    expect(await connector.poll(operator, accept)).toBe("advanced");
    // Gmail's own authentication result is part of the selected metadata now, so a reply's sender can
    // be shown with the result Google reported; `raw` and every other part still never surface.
    expect(accept).toHaveBeenCalledWith([{
      messageId: "newid", threadId: "newthread", labelIds: [], headers: [
        { name: "From", value: "sender@example.invalid" },
        { name: "Authentication-Results", value: "untrusted" },
      ],
    }]);
    const targets = request.mock.calls.map(([url]) => url);
    expect(targets.map((url) => url.pathname)).toEqual(["/token", "/gmail/v1/users/me/history", "/gmail/v1/users/me/messages/newid"]);
    expect(targets[1]?.searchParams.get("startHistoryId")).toBe("100");
    expect(targets[2]?.searchParams.get("format")).toBe("metadata");
    expect(targets[2]?.searchParams.getAll("metadataHeaders"))
      .toEqual(["From", "To", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "Authentication-Results"]);
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "100", pageToken: "opaque" });
    request.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json({ historyId: "150" }));
    await expect(connector.poll(operator, async () => { throw new Error("Disposition not durable"); }))
      .rejects.toThrow("Disposition not durable");
    expect(request.mock.calls[4]?.[0].searchParams.get("pageToken")).toBe("opaque");
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "100", pageToken: "opaque" });
  });

  it("never sweeps on expired history and disconnect deletes local state before attempting revoke", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockClear();
    request.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(new Response(null, { status: 404 }));
    const accept = vi.fn();
    expect(await connector.poll(operator, accept)).toBe("rebaseline_required");
    expect(accept).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([target]) => target.pathname)).toEqual(["/token", "/gmail/v1/users/me/history"]);
    expect(vault.advance).not.toHaveBeenCalled();
    request.mockImplementationOnce(async () => {
      expect(await vault.get(binding)).toBeNull();
      return new Response(null, { status: 503 });
    });
    expect(await connector.disconnect(operator)).toBe("revocation_pending");
    await expect(connector.poll(operator, accept)).rejects.toThrow("not connected");
  });

  it("does not reuse ciphertext across bindings or echo upstream diagnostics", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockClear();
    const wrong = new GmailReadOnlyConnector({ ...config, binding: { ...binding, bindingId: "other" } }, vault, request);
    await expect(wrong.poll(operator, vi.fn())).rejects.toThrow("credential could not be opened");
    expect(request).not.toHaveBeenCalled();
    request.mockRejectedValueOnce(new Error("upstream included credential"));
    await expect(connector.poll(operator, vi.fn())).rejects.toThrow(/^Gmail provider unavailable$/);
  });

  it("bounds a busy page to 50 metadata requests and resumes its tail without skipping or re-reading the prefix", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockClear();
    const records = [0, 1].map((offset) => ({
      messagesAdded: Array.from({ length: 26 }, (_, index) => ({
        message: { id: `fixture_${offset}_${index}`, threadId: "same_thread" },
      })),
    }));
    const queue = (ids: string[]) => {
      request.mockResolvedValueOnce(Response.json(grant))
        .mockResolvedValueOnce(Response.json({ historyId: "150", history: records }));
      for (const id of ids) request.mockResolvedValueOnce(Response.json({ id, threadId: "same_thread" }));
    };
    const ids = records.flatMap((record) => record.messagesAdded.map(({ message }) => message.id));
    queue(ids.slice(0, 50));
    const accept = vi.fn();
    await expect(connector.poll(operator, accept)).resolves.toBe("advanced");
    expect(request).toHaveBeenCalledTimes(52);
    expect(accept.mock.calls[0]?.[0].map((item: { messageId: string }) => item.messageId)).toEqual(ids.slice(0, 50));
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "100", resume: { count: 50, prefix: expect.any(String) } });
    request.mockClear();
    queue(ids.slice(50));
    await expect(connector.poll(operator, accept)).resolves.toBe("advanced");
    expect(request).toHaveBeenCalledTimes(4);
    expect(accept.mock.calls[1]?.[0].map((item: { messageId: string }) => item.messageId)).toEqual(ids.slice(50));
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "150" });
  });

  it("skips a deleted message but delivers later surviving messages and checkpoints the page", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    request.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json({
      historyId: "150", history: [{ messagesAdded: ["gone", "still_here"].map((id) => ({ message: { id, threadId: "t" } })) }],
    })).mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ id: "still_here", threadId: "t" }));
    const accept = vi.fn();
    await expect(connector.poll(operator, accept)).resolves.toBe("advanced");
    expect(accept).toHaveBeenCalledWith([{ messageId: "still_here", threadId: "t", labelIds: [], headers: [] }]);
    expect((await vault.get(binding))?.cursor).toEqual({ historyId: "150" });
  });

  it("pauses a partial-page resume if the already-processed prefix changes", async () => {
    const { connector, request, vault, provision } = setup();
    await provision();
    const cursor = { historyId: "100", resume: { count: 1, prefix: "0".repeat(64) } };
    await vault.advance(binding, { historyId: "100" }, cursor);
    request.mockClear();
    request.mockResolvedValueOnce(Response.json(grant)).mockResolvedValueOnce(Response.json({
      historyId: "150", history: [{ messagesAdded: [{ message: { id: "changed", threadId: "t" } }] }],
    }));
    const accept = vi.fn();
    await expect(connector.poll(operator, accept)).resolves.toBe("rebaseline_required");
    expect(accept).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    expect((await vault.get(binding))?.cursor).toEqual(cursor);
  });
});
