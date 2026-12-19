import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { readPackageTableFromSources } from "../../src/server/gc-intake/body-packages";
import { maxAttachmentBytes } from "../../src/server/gc-intake/live-attachments";
import { liveActionPolicy } from "../../src/server/gc-intake/live-local";
import {
  GmailReadOnlyConnector, gmailAttachmentFields, gmailTextFields, type GmailReadOnlyVault,
} from "../../src/server/mail/gmail-readonly";

/**
 * PIER-45's staging finding: a normal message carrying a CSV arrives as `multipart/mixed` over a
 * `multipart/alternative` body plus the file, and the intake reads the body before it lists
 * attachments. These fixtures are Gmail-shaped and need no network: the transport is a fake, and the
 * sealed vault is the one the rest of the connector boundary tests use.
 */
const binding = { orgId: "test-org", bindingId: "test-binding", subject: "fixture-subject", email: "pier@example.invalid" };
const operator = { userId: "fixture-admin", sessionId: "fixture-session" };
const grant = { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer",
  scope: "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send" };
const config = { binding, operator, clientId: "fixture-client", clientSecret: "fixture-secret",
  encryptionKey: randomBytes(32), testSendGrant: true as const };
const messageId = "18f0c1a2b3d4";
const selected = { messageId, threadId: "thread-1", labelIds: ["INBOX"], headers: [] };
const ready = async () => undefined;
const eligible = async () => undefined;
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const sha = (text: string) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

const bodyText = [
  "Project name: Summit Office",
  "Job reference: SUM-104",
  "Scope: metal deck and roofing",
  "The package sheet is attached.",
].join("\n");
const csv = "package_code,project_name,job_reference,scope,need_by_week,depends_on\nsteel,Summit,SUM-104,Framing,48,\n";
const attachmentId = "ANGjdJ8syntheticcsv_-a1";

async function connector() {
  let saved: Awaited<ReturnType<GmailReadOnlyVault["get"]>> = null;
  const vault: GmailReadOnlyVault = {
    get: vi.fn(async () => saved && structuredClone(saved)),
    insert: vi.fn(async (_binding, account) => {
      if (saved) return false;
      saved = structuredClone(account);
      return true;
    }),
    advance: vi.fn(async (_binding, previous, next) => {
      if (!saved || JSON.stringify(saved.cursor) !== JSON.stringify(previous)) return false;
      saved.cursor = { ...next };
      return true;
    }),
    disconnect: vi.fn(async () => {
      const previous = saved;
      saved = null;
      return previous;
    }),
  };
  // Routed by URL, so a token refresh never consumes a queued message response.
  let payload = (): Response => Response.json({});
  const request = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>(async (url) => {
    const target = url.toString();
    if (target.includes("/token")) return Response.json(grant);
    if (target.includes("/messages/")) return payload();
    if (target.includes("openidconnect")) {
      return Response.json({ sub: binding.subject, email: binding.email, email_verified: true });
    }
    return Response.json({ emailAddress: binding.email, historyId: "100" });
  });
  const instance = new GmailReadOnlyConnector(config, vault, request);
  const url = instance.begin(operator);
  await instance.complete(operator, url.searchParams.get("state")!, "fixture-code");
  const answer = (body: unknown) => { payload = () => Response.json(body); };
  return { instance, request, answer, authorization: url.toString() };
}

/** The envelope Gmail sends for a message with a body and one CSV: mixed over alternative plus file. */
const mixedPayload = () => ({
  id: messageId, threadId: "thread-1", labelIds: ["INBOX"],
  payload: { mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
    { mimeType: "multipart/alternative", filename: "", body: { size: 0 }, parts: [
      { mimeType: "text/plain", filename: "", body: { size: Buffer.byteLength(bodyText), data: b64(bodyText) } },
      { mimeType: "text/html", filename: "", body: { size: 24, data: b64(`<p>${bodyText}</p>`) } },
    ] },
    { mimeType: "text/csv", filename: "summit-packages.csv",
      body: { attachmentId, size: Buffer.byteLength(csv) } },
  ] },
});

describe("a Gmail-shaped mixed message with one CSV", () => {
  it("projects exactly one plain body and lists only the file", async () => {
    const { instance, request, answer } = await connector();
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: mixedPayload().payload });
    const text = await instance.readTestText(operator, selected, ready, eligible);
    expect(text).toBe(bodyText.replaceAll("\r\n", "\n"));

    const [textCall] = request.mock.calls.at(-1)!;
    expect(textCall.searchParams.get("fields")).toBe(gmailTextFields);
    expect(gmailTextFields).toContain("parts(mimeType,filename,body,parts(mimeType,filename,body)))");

    answer(mixedPayload());
    const parts = await instance.listTestAttachments(operator, selected, ready, eligible);
    expect(parts).toEqual([{ filename: "summit-packages.csv", mimeType: "text/csv",
      size: Buffer.byteLength(csv), attachmentId }]);
    const [listCall] = request.mock.calls.at(-1)!;
    expect(listCall.searchParams.get("fields")).toBe(gmailAttachmentFields);
    expect(listCall.toString()).not.toContain(b64(bodyText).slice(0, 24));
  });

  it("digests the same body twice, and only the attached CSV yields a package table", async () => {
    const { instance, answer } = await connector();
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: mixedPayload().payload });
    const first = await instance.readTestText(operator, selected, ready, eligible);
    const second = await instance.readTestText(operator, selected, ready, eligible);
    expect(sha(first)).toBe(sha(second));
    expect(sha(first)).toBe(sha(bodyText));

    // The body alone carries no table; the attachment does, and its rows cite the attachment.
    const bodyOnly = readPackageTableFromSources([{ artifact: "Message body", text: first }]);
    expect(bodyOnly.state).toBe("not_read");
    const withAttachment = readPackageTableFromSources([
      { artifact: "Message body", text: first },
      { artifact: "Attachment summit-packages.csv", text: csv },
    ]);
    expect(withAttachment.state).toBe("found");
    const rows = withAttachment.state === "found" ? withAttachment.packages : [];
    expect(rows.map((row) => row.code)).toEqual(["steel"]);
    expect(rows[0]!.location).toMatch(/^Attachment summit-packages\.csv · line \d+$/);
  });
});

describe("a body that is not exactly one inline plain part", () => {
  const rejects = async (payload: unknown) => {
    const { instance, answer } = await connector();
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload });
    await expect(instance.readTestText(operator, selected, ready, eligible))
      .rejects.toThrow(/Unsupported Gmail text structure|Invalid Gmail test text/);
  };

  it("refuses a file masquerading as the body", async () => {
    await rejects({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
      { mimeType: "text/plain", filename: "body.txt", body: { size: Buffer.byteLength(bodyText), data: b64(bodyText) } },
    ] });
  });

  it("refuses two candidate plain bodies", async () => {
    await rejects({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
      { mimeType: "text/plain", filename: "", body: { size: Buffer.byteLength(bodyText), data: b64(bodyText) } },
      { mimeType: "multipart/alternative", filename: "", body: { size: 0 }, parts: [
        { mimeType: "text/plain", filename: "", body: { size: Buffer.byteLength(bodyText), data: b64(bodyText) } },
      ] },
    ] });
  });

  it("refuses a message with no plain body at all", async () => {
    await rejects({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
      { mimeType: "multipart/alternative", filename: "", body: { size: 0 }, parts: [
        { mimeType: "text/html", filename: "", body: { size: 12, data: b64("<p>only html</p>") } },
      ] },
      { mimeType: "text/csv", filename: "summit-packages.csv", body: { attachmentId, size: Buffer.byteLength(csv) } },
    ] });
  });

  it("refuses a forwarded message standing in for the body", async () => {
    await rejects({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
      { mimeType: "message/rfc822", filename: "forwarded.eml", body: { attachmentId, size: 512 } },
    ] });
  });

  it("still refuses a body over the four-kilobyte bound", async () => {
    const long = "x".repeat(5000);
    await rejects({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
      { mimeType: "text/plain", filename: "", body: { size: long.length, data: b64(long) } },
    ] });
  });
});

describe("a sibling file larger than the inline text bound", () => {
  const bigCsv = 320_000;
  const oversize = 2 * 1024 * 1024 + 1;
  const withSibling = (size: number) => ({ mimeType: "multipart/mixed", filename: "", body: { size: 0 }, parts: [
    { mimeType: "multipart/alternative", filename: "", body: { size: 0 }, parts: [
      { mimeType: "text/plain", filename: "", body: { size: Buffer.byteLength(bodyText), data: b64(bodyText) } },
    ] },
    { mimeType: "text/csv", filename: "summit-packages.csv", body: { attachmentId, size } },
  ] });

  it("still reads the body, and lists the file without fetching its bytes", async () => {
    const { instance, request, answer } = await connector();
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: withSibling(bigCsv) });
    await expect(instance.readTestText(operator, selected, ready, eligible)).resolves.toBe(bodyText);
    // Gate off: the text read touches the message endpoint only, never an attachment endpoint.
    expect(request.mock.calls.some(([url]) => url.toString().includes("/attachments/"))).toBe(false);

    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: withSibling(bigCsv) });
    const parts = await instance.listTestAttachments(operator, selected, ready, eligible);
    expect(parts).toEqual([{ filename: "summit-packages.csv", mimeType: "text/csv", size: bigCsv, attachmentId }]);
    expect(request.mock.calls.some(([url]) => url.toString().includes("/attachments/"))).toBe(false);
  });

  it("leaves an over-2 MiB file to the attachment policy instead of failing the body", async () => {
    const { instance, answer } = await connector();
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: withSibling(oversize) });
    await expect(instance.readTestText(operator, selected, ready, eligible)).resolves.toBe(bodyText);
    answer({ id: messageId, threadId: "thread-1", labelIds: ["INBOX"], payload: withSibling(oversize) });
    const parts = await instance.listTestAttachments(operator, selected, ready, eligible);
    // Declared, so the attachment path can name it; that path is what refuses a file this size.
    expect(parts[0]!.size).toBe(oversize);
    expect(parts[0]!.size).toBeGreaterThan(maxAttachmentBytes);
  });
});

it("reads no attachment part until the operator opens the attachment gate", () => {
  const readOnly = liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_READ_ENABLE: "1" });
  expect(readOnly).toMatchObject({ read: true, attachments: false });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1", PIER_GMAIL_READ_ENABLE: "1",
    PIER_GMAIL_ATTACHMENT_ENABLE: "1" })).toMatchObject({ read: true, attachments: true });
  expect(liveActionPolicy({ PIER_GMAIL_LOCAL_ENABLE: "1", PIER_GMAIL_LIVE_TEST: "1",
    PIER_GMAIL_ATTACHMENT_ENABLE: "1" })).toMatchObject({ read: false, attachments: false });
});
