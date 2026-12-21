import { expect, it } from "vitest";
import { attachmentPartsOf } from "../../src/server/mail/gmail-readonly";
import { googleGmailLiveTestTransport } from "../../src/server/mail/gmail-google-transport";
import { singleMessageId } from "../../src/server/gc-intake/live-workspace-inbox";
import { inboxFailure } from "../../src/server/gc-intake/operator-failure";
import { inboxCopy } from "../../src/components/gc-intake/live-intake-copy";

/**
 * The ids a real mailbox returns are not the ids the pilot's fixtures used. A Gmail attachment
 * reference is base64url like a message id but several hundred characters long, and an RFC
 * Message-ID carries `+`, `.`, `@` and angle brackets. Both were refused by a 128-character
 * provider-id pattern, which is how pressing Record intake on real mail produced a raw schema error.
 */
const rfcId = "<CAMYh5TNuB2rbNyu1MAEhFJ2gUNp-GB4GcEHOSmph7N-_m4+boQ@mail.gmail.com>";
const attachmentId = "ANGjdJ9n8k".repeat(30); // 300 characters, as Gmail returns it

it("keeps a declared attachment whose provider reference is longer than a message id", () => {
  // A real Gmail attachment reference is base64url and several hundred characters long. The message
  // id's 128-character bound applied to it refused every attachment on real mail.
  const payload = { parts: [{ mimeType: "application/pdf", filename: "program.pdf",
    body: { attachmentId, size: 10 } }] };
  expect(attachmentPartsOf(payload)).toEqual([{ filename: "program.pdf", mimeType: "application/pdf",
    size: 10, attachmentId }]);
});

it("drops a declared attachment whose reference is not a provider id at all", () => {
  const payload = { parts: [{ mimeType: "application/pdf", filename: "program.pdf",
    body: { attachmentId: "not a valid/id", size: 10 } }] };
  // One unusable reference drops that part; it must not refuse the whole message.
  expect(attachmentPartsOf(payload)).toEqual([]);
});

it("lets the live-test transport carry a long attachment reference and refuses an unusable one", async () => {
  const seen: string[] = [];
  const transport = googleGmailLiveTestTransport(async (url) => {
    seen.push(String(url));
    return Response.json({ size: 4, data: Buffer.from("text").toString("base64url") });
  }, async () => undefined);
  const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/19b3f0a1b2c3d4e5/attachments/`
    + encodeURIComponent(attachmentId));
  url.searchParams.set("fields", "data,size");
  await transport(url, { method: "GET" }, async () => undefined);
  expect(seen[0]).toContain(encodeURIComponent(attachmentId));
  const bad = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages/19b3f0a1b2c3d4e5/attachments/bad/id");
  bad.searchParams.set("fields", "data,size");
  await expect(transport(bad, { method: "GET" }, async () => undefined)).rejects.toThrow(/metadata boundary/);
  // The connector itself refuses a reference outside the base64url charset, so it never reaches the provider.
  expect(attachmentPartsOf({ parts: [{ mimeType: "application/pdf", filename: "program.pdf",
    body: { attachmentId: "ANGjdJ%20n8k", size: 10 } }] })).toEqual([]);
});

it("accepts a realistic RFC Message-ID on a reply and refuses anything that is not one", () => {
  expect(singleMessageId([rfcId])).toBe(rfcId);
  // The message id pattern the pilot used for API ids would refuse this id; it is not applied here.
  expect(singleMessageId([rfcId]).includes("+")).toBe(true);
  expect(() => singleMessageId([])).toThrow(/counterpart_unattested/);
  expect(() => singleMessageId([rfcId, "<two@example.invalid>"])).toThrow(/counterpart_unattested/);
  expect(() => singleMessageId(["CAMYh5TNuB2rbNyu1MAEhFJ2gUNp@mail.gmail.com"])).toThrow(/counterpart_unattested/);
});

it("says a schema refusal in the operator's words instead of printing the issue list", () => {
  const raw = `[{"origin":"string","code":"invalid_format","format":"regex","path":[],
    "message":"Invalid string: must match pattern /^[A-Za-z0-9_-]{1,128}$/"}]`;
  const state = inboxFailure(new Error(raw));
  expect(state.message).toBe(inboxCopy.failureUnreadable);
  expect(state.message).not.toMatch(/regex|invalid_format|pattern/i);
  const part = inboxFailure(new Error("Attachment unreadable: owner-program.pdf"));
  expect(part.message).toContain("owner-program.pdf");
  expect(part.message).toContain("nothing was recorded");
});
