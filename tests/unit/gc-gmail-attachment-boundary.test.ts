import { describe, expect, it, vi } from "vitest";
import { googleGmailLiveTestTransport } from "../../src/server/mail/gmail-google-transport";
import { attachmentPartsOf, gmailAttachmentFields, gmailTextFields,
  type GmailProviderRequest } from "../../src/server/mail/gmail-readonly";

/**
 * The live-test boundary as a test: exactly the evidence calls Pier means to make are admitted, and a
 * realistic Gmail multipart payload passes the attachment-part listing rather than being rejected by
 * a schema that only ever saw a fixture with one file.
 */
const ready = async () => undefined;
const messageId = "18f0c1a2b3d4";
const attachmentId = "ANGjdJ8syntheticattachmentid_-a1";

function transport(send: ReturnType<typeof vi.fn>): GmailProviderRequest {
  return googleGmailLiveTestTransport(send as unknown as typeof globalThis.fetch, ready);
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("the live Gmail test boundary", () => {
  it("admits the attachment-part listing and the bytes of one attachment of that message", async () => {
    const partsUrl = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`);
    partsUrl.searchParams.set("format", "full");
    partsUrl.searchParams.set("fields", gmailAttachmentFields);
    const bytesUrl = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/attachments/${attachmentId}`);
    bytesUrl.searchParams.set("fields", "data,size");
    const send = vi.fn()
      .mockResolvedValueOnce(ok({ parts: [] }))
      .mockResolvedValueOnce(ok({ size: 3, data: Buffer.from("abc").toString("base64url") }));
    const request = transport(send);
    const eligible = vi.fn(async () => undefined);

    await request(partsUrl, { method: "GET" }, eligible);
    await request(bytesUrl, { method: "GET" }, eligible);
    expect(send).toHaveBeenCalledTimes(2);
    expect(eligible).toHaveBeenCalledTimes(2);
  });

  it("refuses an attachment read with no retained-message eligibility or a query it did not choose", async () => {
    const send = vi.fn().mockResolvedValue(ok({}));
    const request = transport(send);
    const bytesUrl = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/attachments/${attachmentId}`);
    bytesUrl.searchParams.set("fields", "data,size");
    await expect(request(bytesUrl, { method: "GET" })).rejects.toThrow(/eligibility/);

    const stray = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/attachments/${attachmentId}`);
    stray.searchParams.set("fields", "data,size,attachmentId");
    await expect(request(stray, { method: "GET" }, async () => undefined))
      .rejects.toThrow(/outside the metadata boundary|eligibility/);

    const body = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`);
    body.searchParams.set("format", "full");
    body.searchParams.set("fields", gmailTextFields);
    body.searchParams.set("metadataHeaders", "From");
    await expect(request(body, { method: "GET" }, async () => undefined))
      .rejects.toThrow(/outside the metadata boundary|eligibility/);
  });
});

describe("choosing attachment parts out of a real payload", () => {
  it("walks a nested multipart payload and keeps only the files", () => {
    const payload = {
      mimeType: "multipart/mixed",
      headers: [{ name: "Subject", value: "Summit package sheet" }],
      parts: [
        { mimeType: "multipart/alternative", parts: [
          { mimeType: "text/plain", body: { size: 412, data: "RmljdGlvbmFs" } },
          { mimeType: "text/html", body: { size: 512, data: "PGh0bWw+" } },
        ] },
        { mimeType: "text/csv", filename: "packages.csv",
          body: { attachmentId: "ANGjdJ8packagescsv_-a1", size: 320 } },
        { mimeType: "application/pdf", filename: "SUM-104 framing.pdf",
          body: { attachmentId: "ANGjdJ8framingpdf_-a2", size: 48_112 } },
        { mimeType: "image/png", filename: "logo.png", body: { size: 900, data: "iVBORw0K" } },
      ],
    };
    expect(attachmentPartsOf(payload)).toEqual([
      { filename: "packages.csv", mimeType: "text/csv", size: 320, attachmentId: "ANGjdJ8packagescsv_-a1" },
      { filename: "SUM-104 framing.pdf", mimeType: "application/pdf", size: 48_112,
        attachmentId: "ANGjdJ8framingpdf_-a2" },
    ]);
  });
});
