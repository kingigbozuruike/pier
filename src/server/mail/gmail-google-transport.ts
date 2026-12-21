import { gmailAttachmentFields, gmailTextFields, maxOutboundRawChars, type GmailProviderRequest } from "./gmail-readonly";

function allowed(url: URL, method: string) {
  if (url.username || url.password || url.hash || url.search) return false;
  const { origin, pathname } = url;
  return (origin === "https://oauth2.googleapis.com" && method === "POST" && (pathname === "/token" || pathname === "/revoke")) ||
    (origin === "https://openidconnect.googleapis.com" && method === "GET" && pathname === "/v1/userinfo") ||
    (origin === "https://gmail.googleapis.com" && method === "GET" && pathname === "/gmail/v1/users/me/profile");
}

const headerFields = ["From", "To", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "Authentication-Results"];
const historyFields = "history(messagesAdded(message(id,threadId)),id),nextPageToken,historyId";
const messageFields = "id,threadId,labelIds,internalDate,payload(headers)";

function metadataLimit(url: URL, method: string) {
  if (method !== "GET" || url.origin !== "https://gmail.googleapis.com" || url.username || url.password || url.hash) return 0;
  const { pathname, searchParams: params } = url;
  if (pathname === "/gmail/v1/users/me/history" &&
      [...params.keys()].every((key) => ["startHistoryId", "historyTypes", "maxResults", "pageToken", "fields"].includes(key) &&
        params.getAll(key).length === 1) &&
      /^\d{1,32}$/.test(params.get("startHistoryId") ?? "") && (params.get("pageToken")?.length ?? 0) <= 2048 &&
      params.get("historyTypes") === "messageAdded" && params.get("maxResults") === "25" && params.get("fields") === historyFields) {
    return 4 * 1024 * 1024;
  }
  if (/^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]{1,128}$/.test(pathname) &&
      [...params.keys()].every((key) => ["format", "fields", "metadataHeaders"].includes(key)) &&
      params.getAll("format").length === 1 && params.get("format") === "metadata" &&
      params.getAll("fields").length === 1 && params.get("fields") === messageFields &&
      JSON.stringify(params.getAll("metadataHeaders")) === JSON.stringify(headerFields)) {
    return 128 * 1024;
  }
  return 0;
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

export function googleGmailMetadataTransport(
  send: typeof globalThis.fetch, ready: () => Promise<void>,
): GmailProviderRequest {
  const account = googleGmailAccountTransport(send);
  return async (url, init) => {
    if (url.href === "https://oauth2.googleapis.com/token" && init.method === "POST" &&
        init.body instanceof URLSearchParams && init.body.get("grant_type") === "refresh_token" &&
        ["grant_type", "refresh_token", "client_id", "client_secret"].every((key) =>
          init.body instanceof URLSearchParams && init.body.getAll(key).length === 1 && !!init.body.get(key)) &&
        [...init.body.keys()].length === 4) {
      await ready();
      return account(url, init);
    }
    const limit = metadataLimit(url, init.method ?? "GET");
    if (!limit) throw new Error("Gmail request outside the metadata boundary");
    await ready();
    return boundedResponse(await send(url, {
      ...init, redirect: "error", cache: "no-store", signal: init.signal ?? AbortSignal.timeout(5000),
    }), limit);
  };
}

export function googleGmailLiveTestTransport(
  send: typeof globalThis.fetch, ready: () => Promise<void>,
): GmailProviderRequest {
  const metadata = googleGmailMetadataTransport(send, ready);
  return async (url, init, beforeTextFetch) => {
    const method = init.method ?? "GET";
    const params = url.searchParams;
    const text = method === "GET" && url.origin === "https://gmail.googleapis.com" && !url.username && !url.password && !url.hash &&
      /^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname) &&
      [...params.keys()].length === 2 && params.getAll("format").length === 1 && params.get("format") === "full" &&
      params.getAll("fields").length === 1 && params.get("fields") === gmailTextFields;
    const attachmentParts = method === "GET" && url.origin === "https://gmail.googleapis.com" && !url.username &&
      !url.password && !url.hash &&
      /^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname) &&
      [...params.keys()].length === 2 && params.getAll("format").length === 1 && params.get("format") === "full" &&
      params.getAll("fields").length === 1 && params.get("fields") === gmailAttachmentFields;
    const attachmentBytes = method === "GET" && url.origin === "https://gmail.googleapis.com" && !url.username &&
      !url.password && !url.hash &&
      /^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]{1,128}\/attachments\/[A-Za-z0-9_%\-]{1,2048}$/.test(url.pathname) &&
      [...params.keys()].length === 1 && params.getAll("fields").length === 1 && params.get("fields") === "data,size";
    const attachment = attachmentParts || attachmentBytes;
    const outbound = method === "POST" && url.href === "https://gmail.googleapis.com/gmail/v1/users/me/messages/send" &&
      typeof init.body === "string" && init.body.length <= maxOutboundRawChars + 256 &&
      new RegExp(`^\\{"raw":"[A-Za-z0-9_-]{1,${maxOutboundRawChars}}"` + `(?:,"threadId":"[A-Za-z0-9_-]{1,128}")?\\}$`)
        .test(init.body);
    if (!text && !attachment && !outbound) return metadata(url, init);
    await ready();
    if (text || attachment) {
      if (!beforeTextFetch) throw new Error("Gmail evidence request requires retained-message eligibility");
      await beforeTextFetch();
    }
    return boundedResponse(await send(url, {
      ...init, redirect: "error", cache: "no-store", signal: init.signal ?? AbortSignal.timeout(10_000),
    }), text ? 256 * 1024 : attachmentBytes ? 4 * 1024 * 1024 : attachmentParts ? 128 * 1024 : 16 * 1024);
  };
}
