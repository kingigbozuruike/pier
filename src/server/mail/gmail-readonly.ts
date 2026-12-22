import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const gmailRedirectUri = "http://localhost:3210/oauth/gmail/callback";
const readScope = "https://www.googleapis.com/auth/gmail.readonly";
const sendScope = "https://www.googleapis.com/auth/gmail.send";
const emailScope = "https://www.googleapis.com/auth/userinfo.email";
/**
 * The largest raw message the pilot will submit. A text inquiry is a few kilobytes; an inquiry that
 * carries the documents its package cites stays far under this, and the transport refuses anything
 * larger rather than streaming an unbounded body into the account.
 */
export const maxOutboundRawChars = 12 * 1024 * 1024;
const tokenUrl = "https://oauth2.googleapis.com/token";
const api = "https://gmail.googleapis.com/gmail/v1/users/me";
const headers = ["From", "To", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "Authentication-Results"];
const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
/**
 * A provider attachment reference is base64url like a message id, but far longer: real Gmail
 * attachment ids run to several hundred characters, so the message id's 128-character bound does not
 * apply to them and using it here refused every attachment on a real message.
 */
const attachmentReference = z.string().regex(/^[A-Za-z0-9_-]{1,2048}$/);
const historyId = z.string().regex(/^\d{1,32}$/);
const pageToken = z.string().min(1).max(2048);
const token = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192).optional(),
  scope: z.string().max(1024).optional(),
  token_type: z.string().regex(/^Bearer$/i),
});

export type GmailBinding = {
  orgId: string;
  bindingId: string;
  subject?: string;
  email: string;
};
export type GmailOperator = { userId: string; sessionId: string };
export type GmailCursor = { historyId: string; pageToken?: string; resume?: { count: number; prefix: string } };
export type GmailAccount = { subject: string; sealedRefreshToken: string; cursor: GmailCursor };

export interface GmailReadOnlyVault {
  get(binding: GmailBinding): Promise<GmailAccount | null>;
  insert(binding: GmailBinding, account: GmailAccount): Promise<boolean>;
  advance(binding: GmailBinding, previous: GmailCursor, next: GmailCursor): Promise<boolean>;
  disconnect(binding: GmailBinding): Promise<GmailAccount | null>;
}

export type GmailConnectorConfig = {
  clientId: string;
  clientSecret: string;
  encryptionKey: Uint8Array;
  binding: GmailBinding;
  operator: GmailOperator;
  testSendGrant?: true;
};
export type GmailProviderRequest = (url: URL, init: RequestInit, beforeTextFetch?: () => Promise<void>) => Promise<Response>;

const email = (address: string) => address.trim().toLowerCase();
const aad = (binding: GmailBinding, userId: string, subject: string) =>
  Buffer.from(JSON.stringify(["gmail-readonly:v1", binding.orgId, binding.bindingId, userId, subject, email(binding.email)]));

function seal(key: Uint8Array, binding: GmailBinding, userId: string, subject: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(binding, userId, subject));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function unseal(key: Uint8Array, binding: GmailBinding, userId: string, account: GmailAccount) {
  try {
    if (binding.subject && account.subject !== binding.subject) throw new Error();
    const bytes = Buffer.from(account.sealedRefreshToken, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(aad(binding, userId, account.subject));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Gmail credential could not be opened");
  }
}

const profile = z.object({ emailAddress: z.email(), historyId });
const identity = z.object({ sub: z.string().min(1).max(255), email: z.email(), email_verified: z.literal(true) });
const listing = z.object({ id: providerId, threadId: providerId });
const history = z.object({
  historyId,
  nextPageToken: pageToken.optional(),
  history: z.array(z.object({
    messagesAdded: z.array(z.object({ message: listing })).max(1000).optional(),
  })).max(25).optional(),
});
const metadata = listing.extend({
  labelIds: z.array(z.string().max(128)).max(100).optional(),
  /** Gmail's own arrival time in milliseconds since the epoch, when the field is asked for. */
  internalDate: z.string().regex(/^\d{1,20}$/).optional(),
  payload: z.object({ headers: z.array(z.object({
    name: z.string().max(64), value: z.string().max(4096),
  })).max(32).optional() }).optional(),
});
const base64url = /^[A-Za-z0-9_-]*={0,2}$/;
const textPart = z.strictObject({
  mimeType: z.string().max(100),
  filename: z.string().max(200).optional(),
  // A sibling file's declared size is metadata about a part this read ignores, so it is bounded by the
  // attachment policy rather than by the inline text bound; the base64 `data` bound is the response
  // limit, and the projected body's own bound is applied to the chosen text.
  body: z.strictObject({ size: z.int().min(0).max(50 * 1024 * 1024),
    data: z.string().max(174763).regex(base64url).optional(),
    attachmentId: z.string().min(1).max(2048).optional() }),
});
/**
 * A Gmail part, one level of container children deep: enough for the two envelopes a normal message
 * arrives in — `multipart/alternative` over its text parts, or `multipart/mixed` over that
 * alternative plus the attachments.
 */
const textNode = textPart.extend({ parts: z.array(textPart).max(50).optional() });
const textMessage = listing.extend({
  labelIds: z.array(z.string().max(128)).max(100).optional(),
  payload: textNode.extend({ parts: z.array(textNode).max(50).optional() }),
});
export const gmailTextFields = "id,threadId,labelIds,payload(mimeType,filename,body,parts(mimeType,filename,body,"
  + "parts(mimeType,filename,body)))";
export const gmailAttachmentFields = "id,threadId,labelIds,payload(parts(mimeType,filename,body(attachmentId,size)))";
/**
 * A message's parts as Gmail reports them: containers, bodies and inline parts mixed together. This
 * schema stays permissive on purpose — it accepts any part shape — and the attachment list is chosen
 * afterwards from parts that carry both a file name and a provider attachment ID.
 */
const anyPart = z.object({
  mimeType: z.string().max(200).optional(),
  filename: z.string().max(200).optional(),
  body: z.object({
    // Permissive here on purpose: one unusable reference must drop that part, not refuse the message.
    attachmentId: z.string().min(1).max(2048).optional(),
    // Declared metadata only: an oversized file is still listed, so the attachment policy can say so
    // instead of the whole message failing to parse. `attachmentBytes` bounds the bytes actually read.
    size: z.int().min(0).max(50 * 1024 * 1024).optional(),
    data: z.string().max(174_763).optional(),
  }).passthrough().optional(),
  parts: z.array(z.unknown()).max(50).optional(),
}).passthrough();
const attachmentParts = listing.extend({
  labelIds: z.array(z.string().max(128)).max(100).optional(),
  payload: z.object({ parts: z.array(anyPart).max(50).optional() }).passthrough().optional(),
});
const attachmentBytes = z.strictObject({
  size: z.int().min(1).max(2 * 1024 * 1024),
  data: z.string().max(2_796_203).regex(base64url),
});

export function attachmentPartsOf(payload: unknown): GmailAttachmentPart[] {
  const root = z.object({ parts: z.array(anyPart).max(50).optional() }).passthrough().safeParse(payload);
  if (!root.success) throw new Error("Unsupported Gmail text structure");
  const candidates: z.infer<typeof anyPart>[] = [];
  for (const part of root.data.parts ?? []) {
    candidates.push(part);
    for (const nested of part.parts ?? []) {
      const parsed = anyPart.safeParse(nested);
      if (parsed.success) candidates.push(parsed.data);
    }
  }
  return candidates.flatMap((part) => {
    const attachmentId = part.body?.attachmentId;
    const size = part.body?.size;
    if (!part.filename || !attachmentId || !size || !part.mimeType) return [];
    if (!attachmentReference.safeParse(attachmentId).success) return [];
    return [{ filename: part.filename, mimeType: part.mimeType, size, attachmentId }];
  }).slice(0, 20);
}

export interface GmailAttachmentPart {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

type TextPart = z.infer<typeof textPart>;
type TextNode = z.infer<typeof textNode>;

/** A part that carries the message body itself: plain text, no file name, no children of its own. */
const isBodyPart = (part: TextPart) => part.mimeType === "text/plain" && !part.filename;
const isHtmlPart = (part: TextPart) => part.mimeType === "text/html" && !part.filename;
/** A named file — an attachment or an inlined image, never a body, whatever its declared type. */
const isFilePart = (part: TextPart) => !!part.filename;
const isForwardedMessage = (part: TextPart) =>
  part.mimeType === "message/rfc822" || part.mimeType === "message/global";

/** The one plain body of a `multipart/alternative`, or null when its children are not that shape. */
function alternativeBody(part: TextNode): TextPart["body"] | null {
  const children = part.parts ?? [];
  const plain = children.filter(isBodyPart);
  const html = children.filter(isHtmlPart);
  const rest = children.filter((child) => !isBodyPart(child) && !isHtmlPart(child));
  return part.mimeType === "multipart/alternative" && plain.length === 1 && html.length <= 1 && !rest.length
    ? plain[0]!.body : null;
}

/**
 * The message's own plain body, from the two envelopes Gmail uses: a bare `text/plain`, a
 * `multipart/alternative` over its text parts, or a `multipart/mixed` whose single body sits beside
 * attachments. Exactly one body is admitted. A part with a file name, a forwarded message or any
 * other structure is never read as the body, and an ambiguous or missing body fails closed.
 */
function plainPart(payload: TextNode) {
  if (isBodyPart(payload) && !(payload.parts?.length)) return payload.body;
  const children = payload.parts ?? [];
  if (payload.mimeType === "multipart/alternative") {
    const body = alternativeBody(payload);
    if (body) return body;
  }
  if (payload.mimeType === "multipart/mixed") {
    const bodies: TextPart["body"][] = [];
    for (const child of children) {
      if (isBodyPart(child)) { bodies.push(child.body); continue; }
      if (isHtmlPart(child) || isFilePart(child)) continue;
      if (child.mimeType === "multipart/alternative" && !isForwardedMessage(child)) {
        const body = alternativeBody(child);
        if (body) { bodies.push(body); continue; }
      }
      throw new Error("Unsupported Gmail text structure");
    }
    if (bodies.length === 1) return bodies[0]!;
  }
  throw new Error("Unsupported Gmail text structure");
}

export type GmailHeaderPage = Array<{
  messageId: string;
  threadId: string;
  labelIds: string[];
  headers: { name: string; value: string }[];
  /** Gmail's arrival time for the message, when the provider states one. */
  receivedAt?: Date | null;
}>;

export class GmailReadOnlyConnector {
  private pending?: { state: string; verifier: string; expires: number };

  constructor(private readonly config: GmailConnectorConfig, private readonly vault: GmailReadOnlyVault, private readonly request: GmailProviderRequest) {
    if (config.encryptionKey.byteLength !== 32 || !config.clientId || !config.clientSecret ||
        !z.email().safeParse(config.binding.email).success ||
        !config.operator.userId || !config.operator.sessionId) {
      throw new Error("Gmail connector configuration is incomplete");
    }
  }

  private checkOperator(operator: GmailOperator) {
    if (operator.userId !== this.config.operator.userId || operator.sessionId !== this.config.operator.sessionId) {
      throw new Error("Gmail operator session mismatch");
    }
  }

  begin(operator: GmailOperator) {
    this.checkOperator(operator);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    this.pending = { state, verifier, expires: Date.now() + 5 * 60_000 };
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: gmailRedirectUri,
      response_type: "code",
      scope: `openid email ${readScope}${this.config.testSendGrant ? ` ${sendScope}` : ""}`,
      access_type: "offline",
      prompt: "consent",
      login_hint: this.config.binding.email,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString();
    return url;
  }

  private async call(url: string | URL, init: RequestInit, beforeTextFetch?: () => Promise<void>) {
    try {
      const options = { ...init, redirect: "error" as const, cache: "no-store" as const, signal: AbortSignal.timeout(5000) };
      return await (beforeTextFetch ? this.request(new URL(url), options, beforeTextFetch) : this.request(new URL(url), options));
    } catch {
      throw new Error("Gmail provider unavailable");
    }
  }

  private async decode<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    try {
      if (response.ok) return schema.parse(await response.json());
    } catch {
      throw new Error("Gmail provider response rejected");
    }
    // The status, and the provider's one-word reason when it gives one, are kept off the message so a caller can
    // tell an outage or a rate limit from a refusal. Nothing else of the body is kept.
    const body = await response.json().catch(() => undefined) as
      { error?: { status?: unknown; errors?: { reason?: unknown }[] } } | undefined;
    const word = body?.error?.errors?.[0]?.reason ?? body?.error?.status;
    const reason = typeof word === "string" && /^[A-Za-z_]{1,40}$/.test(word) ? word : undefined;
    throw Object.assign(new Error("Gmail provider response rejected"), { status: response.status, reason });
  }

  private async exchange(params: Record<string, string>, initial: boolean) {
    const response = await this.call(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({ ...params, client_id: this.config.clientId, client_secret: this.config.clientSecret }),
    });
    const result = await this.decode(response, token);
    if (initial || result.scope !== undefined || this.config.testSendGrant) {
      const scopes = result.scope?.split(/\s+/) ?? [];
      const allowed = [readScope, "openid", "email", emailScope, ...(this.config.testSendGrant ? [sendScope] : [])];
      if (!scopes.includes(readScope) || (this.config.testSendGrant && !scopes.includes(sendScope)) ||
          scopes.some((scope) => !allowed.includes(scope))) throw new Error("Unexpected Gmail grant");
    }
    return result;
  }

  private consume(operator: GmailOperator, state: string, signal?: AbortSignal) {
    this.checkOperator(operator);
    const attempt = this.pending;
    if (signal?.aborted || !attempt || attempt.expires <= Date.now() || !/^[A-Za-z0-9_-]{43}$/.test(state) ||
        !timingSafeEqual(Buffer.from(state), Buffer.from(attempt.state))) {
      throw new Error("Invalid or expired Gmail authorization");
    }
    this.pending = undefined;
    return attempt;
  }

  deny(operator: GmailOperator, state: string, signal?: AbortSignal) {
    this.consume(operator, state, signal);
  }

  async complete(operator: GmailOperator, state: string, code: string, signal?: AbortSignal, onConsumed?: () => void) {
    if (!code || code.length > 4096) throw new Error("Invalid or expired Gmail authorization");
    const attempt = this.consume(operator, state, signal);
    onConsumed?.();
    const binding = this.config.binding;
    if (await this.vault.get(binding)) throw new Error("Gmail mailbox already connected");
    const grant = await this.exchange({
      code, code_verifier: attempt.verifier, grant_type: "authorization_code", redirect_uri: gmailRedirectUri,
    }, true);
    if (!grant.refresh_token) throw new Error("Gmail offline grant missing");
    const auth = { headers: { Authorization: `Bearer ${grant.access_token}` } };
    const user = await this.decode(await this.call("https://openidconnect.googleapis.com/v1/userinfo", auth), identity);
    if ((binding.subject && user.sub !== binding.subject) || email(user.email) !== email(binding.email)) {
      throw new Error("Gmail account does not match the authorized binding");
    }
    const inbox = await this.decode(await this.call(`${api}/profile`, auth), profile);
    if (email(inbox.emailAddress) !== email(binding.email)) throw new Error("Gmail mailbox address mismatch");
    if (signal?.aborted) throw new Error("Gmail authorization cancelled");
    const saved = await this.vault.insert(binding, {
      subject: user.sub,
      sealedRefreshToken: seal(this.config.encryptionKey, binding, operator.userId, user.sub, grant.refresh_token),
      cursor: { historyId: inbox.historyId },
    });
    if (!saved) throw new Error("Gmail mailbox already connected");
  }

  async poll(
    operator: GmailOperator, accept: (page: GmailHeaderPage) => Promise<void>,
  ): Promise<"advanced" | "rebaseline_required" | "cursor_conflict"> {
    return this.pollAndCommit(operator, async (page, previous, next) => {
      await accept(page);
      return await this.vault.advance(this.config.binding, previous, next) ? "advanced" : "cursor_conflict";
    });
  }

  private async access(operator: GmailOperator) {
    this.checkOperator(operator);
    const account = await this.vault.get(this.config.binding);
    if (!account) throw new Error("Gmail mailbox is not connected");
    const grant = await this.exchange({
      grant_type: "refresh_token", refresh_token: unseal(this.config.encryptionKey, this.config.binding, operator.userId, account),
    }, false);
    return { account, auth: { headers: { Authorization: `Bearer ${grant.access_token}` } } };
  }

  private async readHeaders(messageId: string, auth: RequestInit) {
    const message = new URL(`${api}/messages/${providerId.parse(messageId)}`);
    message.searchParams.set("format", "metadata");
    message.searchParams.set("fields", "id,threadId,labelIds,internalDate,payload(headers)");
    for (const header of headers) message.searchParams.append("metadataHeaders", header);
    const response = await this.call(message, auth);
    if (response.status === 404) return null;
    const selected = await this.decode(response, metadata);
    if (selected.id !== messageId) throw new Error("Gmail message identity mismatch");
    const millis = selected.internalDate === undefined ? Number.NaN : Number(selected.internalDate);
    const receivedAt = Number.isSafeInteger(millis) && millis > 0 ? new Date(millis) : null;
    return {
      messageId, threadId: selected.threadId, labelIds: selected.labelIds ?? [],
      headers: (selected.payload?.headers ?? []).filter((header) =>
        headers.some((wanted) => wanted.toLowerCase() === header.name.toLowerCase())),
      ...(receivedAt ? { receivedAt } : {}),
    };
  }

  async inspectTestMessage(operator: GmailOperator, messageId: string, ready: () => Promise<void>) {
    if (!this.config.testSendGrant) throw new Error("Gmail test session disabled");
    await ready();
    const { auth } = await this.access(operator);
    await ready();
    const selected = await this.readHeaders(messageId, auth);
    if (!selected) throw new Error("Gmail test message unavailable");
    return selected;
  }

  async readTestText(operator: GmailOperator, selected: GmailHeaderPage[number], ready: () => Promise<void>, eligible: () => Promise<void>) {
    if (!this.config.testSendGrant) throw new Error("Gmail test session disabled");
    if (selected.labelIds.some((label) => ["SENT", "SPAM", "TRASH", "DRAFT"].includes(label))) {
      throw new Error("Gmail test message is excluded");
    }
    const message = new URL(`${api}/messages/${providerId.parse(selected.messageId)}`);
    message.searchParams.set("format", "full");
    message.searchParams.set("fields", gmailTextFields);
    await ready();
    const { auth } = await this.access(operator);
    await ready();
    await eligible();
    const body = await this.decode(await this.call(message, auth, eligible), textMessage);
    if (body.id !== selected.messageId || body.threadId !== selected.threadId ||
        (body.labelIds ?? []).some((label) => ["SENT", "SPAM", "TRASH", "DRAFT"].includes(label))) {
      throw new Error("Gmail test text identity changed");
    }
    const { data, size } = plainPart(body.payload);
    const bytes = Buffer.from(data ?? "", "base64url");
    if (!data || size < 1 || size > 4096 || bytes.length !== size || bytes.toString("base64url") !== data.replace(/=+$/, "")) {
      throw new Error("Invalid Gmail test text");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
    if (!text.trim() || [...text].some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 && char !== "\n" && char !== "\t" || code === 127;
    })) throw new Error("Invalid Gmail test text");
    return text;
  }

  /**
   * The attachment parts the retained message declares. No bytes are read here: the caller gets the
   * names, types, sizes and provider attachment IDs, and reads each one deliberately afterwards.
   */
  async listTestAttachments(operator: GmailOperator, selected: GmailHeaderPage[number], ready: () => Promise<void>,
    eligible: () => Promise<void>): Promise<GmailAttachmentPart[]> {
    if (!this.config.testSendGrant) throw new Error("Gmail test session disabled");
    if (selected.labelIds.some((label) => ["SENT", "SPAM", "TRASH", "DRAFT"].includes(label))) {
      throw new Error("Gmail test message is excluded");
    }
    const message = new URL(`${api}/messages/${providerId.parse(selected.messageId)}`);
    message.searchParams.set("format", "full");
    message.searchParams.set("fields", gmailAttachmentFields);
    await ready();
    const { auth } = await this.access(operator);
    await ready();
    await eligible();
    const body = await this.decode(await this.call(message, auth, eligible), attachmentParts);
    if (body.id !== selected.messageId || body.threadId !== selected.threadId ||
        (body.labelIds ?? []).some((label) => ["SENT", "SPAM", "TRASH", "DRAFT"].includes(label))) {
      throw new Error("Gmail test attachment identity changed");
    }
    return attachmentPartsOf(body.payload);
  }

  /**
   * Choose the attachment parts out of a message payload. A real payload nests a
   * multipart/alternative under a multipart/mixed, so containers and inline bodies are walked but
   * only parts with a file name, a provider attachment ID, a size and a type become attachments.
   */
  async readTestAttachment(operator: GmailOperator, selected: GmailHeaderPage[number], part: GmailAttachmentPart,
    ready: () => Promise<void>, eligible: () => Promise<void>): Promise<Buffer> {
    if (!this.config.testSendGrant) throw new Error("Gmail test session disabled");
    const url = new URL(`${api}/messages/${providerId.parse(selected.messageId)}/attachments/` +
      encodeURIComponent(attachmentReference.parse(part.attachmentId)));
    url.searchParams.set("fields", "data,size");
    await ready();
    const { auth } = await this.access(operator);
    await ready();
    await eligible();
    const payload = await this.decode(await this.call(url, auth, eligible), attachmentBytes);
    if (payload.size !== part.size) throw new Error("Invalid Gmail test attachment");
    const bytes = Buffer.from(payload.data, "base64url");
    if (bytes.length !== payload.size || bytes.toString("base64url") !== payload.data.replace(/=+$/, "")) {
      throw new Error("Invalid Gmail test attachment");
    }
    return bytes;
  }

  async sendTestMime(operator: GmailOperator, raw: string, ready: () => Promise<void>, dispatchable: () => Promise<void>, threadId?: string) {
    // A message may carry authorized documents, so the bound is the send size rather than a text-only
    // message: the pilot's own attachment policy keeps a real inquiry far below it.
    if (!this.config.testSendGrant || !new RegExp(`^[A-Za-z0-9_-]{1,${maxOutboundRawChars}}$`).test(raw) ||
        (threadId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(threadId))) throw new Error("Gmail send not submitted");
    let auth: RequestInit;
    try {
      await ready();
      ({ auth } = await this.access(operator));
      await ready();
      await dispatchable();
    } catch {
      throw new Error("Gmail send not submitted");
    }
    return this.decode(await this.call(`${api}/messages/send`, {
      method: "POST", headers: { ...auth.headers, "content-type": "application/json" },
      body: JSON.stringify(threadId === undefined ? { raw } : { raw, threadId }),
    }), listing);
  }

  async pollAndCommit(
    operator: GmailOperator,
    commit: (page: GmailHeaderPage, previous: GmailCursor, next: GmailCursor) => Promise<"advanced" | "cursor_conflict">,
  ): Promise<"advanced" | "rebaseline_required" | "cursor_conflict"> {
    const { account, auth } = await this.access(operator);
    const url = new URL(`${api}/history`);
    url.search = new URLSearchParams({
      startHistoryId: account.cursor.historyId, historyTypes: "messageAdded", maxResults: "25",
      fields: "history(messagesAdded(message(id,threadId)),id),nextPageToken,historyId",
    }).toString();
    if (account.cursor.pageToken) url.searchParams.set("pageToken", account.cursor.pageToken);
    const response = await this.call(url, auth);
    if (response.status === 404) return "rebaseline_required";
    const page = await this.decode(response, history);
    const unique = new Map<string, string>();
    for (const record of page.history ?? []) {
      for (const { message } of record.messagesAdded ?? []) {
        const previous = unique.get(message.id);
        if (previous && previous !== message.threadId) throw new Error("Gmail history identity conflict");
        unique.set(message.id, message.threadId);
      }
    }
    const listed = [...unique];
    const prefix = (count: number) =>
      createHash("sha256").update(JSON.stringify(listed.slice(0, count))).digest("hex");
    const start = account.cursor.resume?.count ?? 0;
    if (account.cursor.resume && (start > listed.length || account.cursor.resume.prefix !== prefix(start))) {
      return "rebaseline_required";
    }
    const end = Math.min(start + 50, listed.length);
    const output: GmailHeaderPage = [];
    for (const [messageId, threadId] of listed.slice(start, end)) {
      const selected = await this.readHeaders(messageId, auth);
      if (!selected) continue;
      if (selected.threadId !== threadId) throw new Error("Gmail message identity mismatch");
      output.push(selected);
    }
    const next = end < listed.length
      ? { ...account.cursor, resume: { count: end, prefix: prefix(end) } }
      : page.nextPageToken
        ? { historyId: account.cursor.historyId, pageToken: page.nextPageToken }
        : { historyId: page.historyId };
    return commit(output, account.cursor, next);
  }

  async disconnect(operator: GmailOperator): Promise<"revoked" | "revocation_pending" | "not_connected"> {
    this.checkOperator(operator);
    this.pending = undefined;
    const binding = this.config.binding;
    const account = await this.vault.disconnect(binding);
    if (!account) return "not_connected";
    try {
      const response = await this.call("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        body: new URLSearchParams({ token: unseal(this.config.encryptionKey, binding, operator.userId, account) }),
      });
      return response.ok ? "revoked" : "revocation_pending";
    } catch {
      return "revocation_pending";
    }
  }
}
