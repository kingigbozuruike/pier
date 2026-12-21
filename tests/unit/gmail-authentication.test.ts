import { expect, it } from "vitest";
import { authenticatedSender, gmailAuthentication, gmailAuthenticationLine } from "../../src/server/gc-intake/gmail-authentication";
import { admissionHeaders } from "../../src/server/gc-intake/gmail-admission";

/**
 * Gmail stamps inbound mail with its own authentication result. That header is the only evidence in
 * the mailbox about who sent a message, so the verdict it produces decides whether a reply is shown as
 * verified — and a result this parser cannot read must never be treated as one.
 */
const gmail = (methods: string, from = "acme.example") =>
  `mx.google.com; dkim=pass header.i=@${from} header.s=google header.b=abc; `
  + `spf=pass (google.com: domain of kim@${from} designates 1.2.3.4 as permitted sender) smtp.mailfrom=kim@${from}; `
  + `dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=${from}` + (methods ? `; ${methods}` : "");

it("reads a passing Gmail result and the domain it aligned", () => {
  expect(gmailAuthentication(gmail(""))).toEqual({ verdict: "pass", dmarc: "pass", spf: "pass", dkim: "pass",
    domain: "acme.example" });
  expect(authenticatedSender("Kim <kim@acme.example>", gmailAuthentication(gmail("")))).toBe("kim@acme.example");
});

it("never treats a failed, missing or unreadable result as verified", () => {
  const failed = gmailAuthentication("mx.google.com; dmarc=fail (p=REJECT sp=REJECT) header.from=acme.example; "
    + "spf=fail smtp.mailfrom=spoof.example");
  expect(failed.verdict).toBe("fail");
  expect(authenticatedSender("kim@acme.example", failed)).toBeUndefined();
  // A result that names no method, an empty header, an injected header value and a header Gmail did
  // not write all stay unverified rather than becoming a pass by default.
  for (const value of ["", "mx.google.com", "dmarc=pass\r\nheader.from=acme.example", "x".repeat(4097)]) {
    expect(gmailAuthentication(value).verdict).toBe("none");
  }
  expect(gmailAuthentication("mx.google.com; dmarc=pass header.from=acme.example").verdict).toBe("none");
});

it("keeps a passing result whose aligned domain is not the From domain unverified", () => {
  const other = gmailAuthentication(gmail("", "other.example"));
  expect(other.verdict).toBe("pass");
  expect(authenticatedSender("kim@acme.example", other)).toBeUndefined();
  expect(authenticatedSender("not-an-address", other)).toBeUndefined();
});

it("says in words whether Gmail verified the sender", () => {
  expect(gmailAuthenticationLine(gmailAuthentication(gmail(""))))
    .toBe("Gmail authenticated this sender (dmarc pass, spf pass, dkim pass, aligned domain acme.example).");
  expect(gmailAuthenticationLine(gmailAuthentication("mx.google.com; dmarc=fail header.from=acme.example")))
    .toBe("Gmail's authentication of this sender did not pass. Treat the sender as unverified.");
  expect(gmailAuthenticationLine(gmailAuthentication(""))).toMatch(/no usable authentication result/);
});

it("carries the verdict into admission, so a real reply is no longer always unverified", () => {
  const headers = (authentication: string) => [
    { name: "From", value: "trade@acme.example" }, { name: "To", value: "pilot@pier.example" },
    { name: "Subject", value: "Re: Harbor steel" }, { name: "Authentication-Results", value: authentication },
  ];
  const verified = admissionHeaders({ messageId: "m1", threadId: "t1", labelIds: [], headers: headers(gmail("")) });
  expect(verified.authenticatedSender).toBe("trade@acme.example");
  expect(verified.invalid).toBe(false);
  // Without the header — or with one that did not pass — the sender stays unnamed, exactly as before.
  const absent = admissionHeaders({ messageId: "m1", threadId: "t1", labelIds: [],
    headers: headers("").filter(({ name }) => name !== "Authentication-Results") });
  expect(absent.authenticatedSender).toBeUndefined();
  const spoofed = admissionHeaders({ messageId: "m1", threadId: "t1", labelIds: [],
    headers: headers("mx.google.com; dmarc=fail header.from=acme.example") });
  expect(spoofed.authenticatedSender).toBeUndefined();
});
