import { request as httpRequest } from "node:http";
import { Server } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { connectLocalGmail, gmailCallbackOutcome, gmailLocalCallbackRequest } from "../../src/server/mail/gmail-local-control";
import { googleGmailAccountTransport, googleGmailLiveTestTransport, googleGmailMetadataTransport } from "../../src/server/mail/gmail-google-transport";
import { gmailTextFields } from "../../src/server/mail/gmail-readonly";

describe("local Gmail account setup boundary", () => {
  it("waits for an active callback to reconcile cancellation before reporting the connection", async () => {
    const callback = gmailCallbackOutcome();
    const finished = vi.fn();
    void callback.result.then(finished);
    expect(callback.enter()).toBe(true);
    callback.cancel();
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    expect(callback.enter()).toBe(false);
    callback.complete(true);
    await expect(callback.result).resolves.toBe(true);
    const rejected = gmailCallbackOutcome();
    expect(rejected.enter()).toBe(true);
    rejected.cancel();
    rejected.complete(false);
    await expect(rejected.result).resolves.toBe(false);
  });

  it("keeps the listener for a stray callback then releases it after a terminal denial", async () => {
    const original = Server.prototype.listen;
    const observed: { server?: Server; requestedPort?: unknown; requestedHost?: unknown } = {};
    const bind = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      observed.server = this;
      observed.requestedPort = args[0];
      observed.requestedHost = args[1];
      return Reflect.apply(original, this, [0, "127.0.0.1", args[2]]);
    } as typeof original);
    const abort = new AbortController();
    const deadline = AbortSignal.timeout(4000);
    const get = (query: string) => new Promise<number | undefined>((resolve, reject) => {
      const local = observed.server?.address();
      if (!local || typeof local === "string") return reject(new Error("Fixture listener unavailable"));
      httpRequest({ host: "127.0.0.1", port: local.port, path: `/oauth/gmail/callback?${query}`, headers: { Host: "localhost:3210" } },
        (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); }).on("error", reject).end();
    });
    try {
      await expect(connectLocalGmail(
        () => new URL("https://fixture.invalid/consent"),
        async (request) => new Response("Rejected.", {
          status: new URL(request.url).searchParams.get("state") === "current" ? 410 : 400,
        }),
        async () => {
          expect(await get("state=stray&error=access_denied")).toBe(400);
          expect(observed.server?.listening).toBe(true);
          expect(await get("state=current&error=access_denied")).toBe(400);
        },
        AbortSignal.any([abort.signal, deadline]),
      )).rejects.toThrow("did not complete");
      expect(deadline.aborted).toBe(false);
      expect(observed.requestedPort).toBe(3210);
      expect(observed.requestedHost).toBe("127.0.0.1");
      expect(observed.server?.listening).toBe(false);
    } finally {
      abort.abort();
      bind.mockRestore();
    }
  });

  it("accepts only the exact loopback host and path, without trusting forwarding headers", () => {
    const path = "/oauth/gmail/callback?state=example&code=example";
    expect(gmailLocalCallbackRequest("GET", "localhost:3210", path)?.url).toBe(`http://localhost:3210${path}`);
    for (const host of ["localhost:3101", "127.0.0.1:3210", "localhost:3210, other", "evil.invalid:3210"]) {
      expect(gmailLocalCallbackRequest("GET", host, path)).toBeNull();
    }
    for (const target of [`http://localhost:3210${path}`, `/wrong${path}`, `${path}#fragment`, `${path}${"a".repeat(8192)}`]) {
      expect(gmailLocalCallbackRequest("GET", "localhost:3210", target)).toBeNull();
    }
    expect(gmailLocalCallbackRequest("POST", "localhost:3210", path)).toBeNull();
  });

  it("permits only identity and grant setup HTTPS paths, with no redirects or Gmail message reads", async () => {
    const http = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ fixture: true }));
    const send = googleGmailAccountTransport(http);
    for (const [url, method] of [
      ["https://oauth2.googleapis.com/token", "POST"],
      ["https://openidconnect.googleapis.com/v1/userinfo", "GET"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/profile", "GET"],
      ["https://oauth2.googleapis.com/revoke", "POST"],
    ] as const) {
      await expect((await send(new URL(url), { method })).json()).resolves.toEqual({ fixture: true });
    }
    expect(http.mock.calls.map(([, init]) => init?.redirect)).toEqual(["error", "error", "error", "error"]);
    for (const url of [
      "https://gmail.googleapis.com/gmail/v1/users/me/history",
      "https://gmail.googleapis.com/gmail/v1/users/me/messages",
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/1?format=metadata",
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/1/attachments/2",
      "https://gmail.googleapis.com/gmail/v1/users/me/profile?access_token=private",
      "https://oauth2.googleapis.com.evil.invalid/token",
    ]) {
      await expect(send(new URL(url), {})).rejects.toThrow("account setup boundary");
    }
    expect(http).toHaveBeenCalledTimes(4);
  });

  it("bounds the response stream, cancels overflow, and removes private error bodies", async () => {
    const http = vi.fn<typeof globalThis.fetch>();
    const send = googleGmailAccountTransport(http);
    const url = new URL("https://oauth2.googleapis.com/token");
    const cancel = vi.fn();
    http.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(32_769)); },
      cancel,
    })));
    await expect(send(url, { method: "POST" })).rejects.toThrow(/^Gmail response limit exceeded$/);
    expect(cancel).toHaveBeenCalledOnce();
    http.mockResolvedValueOnce(new Response("private token diagnostic", { status: 401 }));
    const denied = await send(url, { method: "POST" });
    expect(denied.status).toBe(401);
    expect(await denied.text()).toBe("");
  });

  it("blocks content and writes on the metadata transport and gates every allowed request on retention", async () => {
    const http = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ fixture: true }));
    const ready = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const poll = googleGmailMetadataTransport(http, ready);
    const denied = [
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages", "GET"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture?format=full", "GET"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture?format=raw", "GET"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture/attachments/id", "GET"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture/modify", "POST"],
      ["https://gmail.googleapis.com/gmail/v1/users/me/messages/send", "POST"],
    ];
    for (const [url, method] of denied) await expect(poll(new URL(url!), { method })).rejects.toThrow("metadata boundary");
    expect(ready).not.toHaveBeenCalled();
    const selected = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture");
    selected.searchParams.set("format", "metadata");
    selected.searchParams.set("fields", "id,threadId,labelIds,internalDate,payload(headers)");
    for (const name of ["From", "To", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "Authentication-Results"]) {
      selected.searchParams.append("metadataHeaders", name);
    }
    ready.mockRejectedValueOnce(new Error("retention down"));
    await expect(poll(selected, {})).rejects.toThrow("retention down");
    expect(http).not.toHaveBeenCalled();
    await expect((await poll(selected, {})).json()).resolves.toEqual({ fixture: true });
    expect(http).toHaveBeenCalledOnce();
  });

  it("allows only the exact raw or raw plus validated threadId send body on the live-test transport", async () => {
    const http = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ id: "m", threadId: "t" }));
    const ready = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const live = googleGmailLiveTestTransport(http, ready);
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    for (const body of ['{"raw":"abc_-"}', '{"raw":"abc_-","threadId":"t-1_A"}']) {
      await expect((await live(url, { method: "POST", body })).json()).resolves.toEqual({ id: "m", threadId: "t" });
    }
    expect(http).toHaveBeenCalledTimes(2);
    for (const body of ['{"threadId":"t","raw":"abc"}', '{"raw":"abc","threadId":""}', '{"raw":"abc","threadId":"a b"}',
      '{"raw":"abc","labelIds":["INBOX"]}', '{"raw":"abc","threadId":"t","extra":1}', `{"raw":"abc","threadId":"${"a".repeat(129)}"}`]) {
      await expect(live(url, { method: "POST", body })).rejects.toThrow();
    }
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("requires the per-message gate after transport readiness and immediately before a full-body fetch", async () => {
    const events: string[] = [];
    const http = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => { events.push("fetch"); return Response.json({}); });
    const live = googleGmailLiveTestTransport(http, async () => { events.push("ready"); });
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/fixture");
    url.searchParams.set("format", "full");
    url.searchParams.set("fields", gmailTextFields);
    await expect(live(url, { method: "GET" })).rejects.toThrow("requires retained-message eligibility");
    expect(http).not.toHaveBeenCalled();
    events.length = 0;
    await live(url, { method: "GET" }, async () => { events.push("eligible"); });
    expect(events).toEqual(["ready", "eligible", "fetch"]);
  });
});
