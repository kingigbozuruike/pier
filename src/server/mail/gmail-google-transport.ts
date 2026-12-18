import type { GmailProviderRequest } from "./gmail-readonly";

function allowed(url: URL, method: string) {
  if (url.username || url.password || url.hash || url.search) return false;
  const { origin, pathname } = url;
  return (origin === "https://oauth2.googleapis.com" && method === "POST" && (pathname === "/token" || pathname === "/revoke")) ||
    (origin === "https://openidconnect.googleapis.com" && method === "GET" && pathname === "/v1/userinfo") ||
    (origin === "https://gmail.googleapis.com" && method === "GET" && pathname === "/gmail/v1/users/me/profile");
}

async function boundedResponse(response: Response, limit: number) {
  const status = response.status;
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    return new Response(null, { status });
  }
  const reader = response.body.getReader();
  try {
    if (Number(response.headers.get("content-length")) > limit) throw new Error("Gmail response limit exceeded");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("Gmail response limit exceeded");
      chunks.push(value);
    }
    return new Response(Buffer.concat(chunks), { status });
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function googleGmailAccountTransport(send: typeof globalThis.fetch): GmailProviderRequest {
  return async (url, init) => {
    if (!allowed(url, init.method ?? "GET")) throw new Error("Gmail request outside the account setup boundary");
    return boundedResponse(await send(url, {
      ...init, redirect: "error", cache: "no-store", signal: init.signal ?? AbortSignal.timeout(5000),
    }), 32 * 1024);
  };
}
