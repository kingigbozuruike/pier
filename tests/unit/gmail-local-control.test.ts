import { describe, expect, it, vi } from "vitest";
import { gmailCallbackOutcome, gmailLocalCallbackRequest } from "../../src/server/mail/gmail-local-control";
import { googleGmailAccountTransport } from "../../src/server/mail/gmail-google-transport";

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
});
