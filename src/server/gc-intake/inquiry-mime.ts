import { randomUUID } from "node:crypto";

/**
 * The exact message an approved inquiry becomes. Text on its own is a plain message; with authorized
 * documents it is a multipart message whose every part is named in the approval, so what the
 * counterpart receives is what the operator reviewed. Nothing here invents a filename or a type: the
 * attachments are the pinned document set, and their bytes are verified against it before this runs.
 */
export interface OutboundAttachment {
  filename: string;
  contentType: string;
  sha256: string;
  bytes: Buffer;
}

export interface OutboundMessage {
  from: string;
  to: string;
  subject: string;
  rfcMessageId: string;
  bodyText: string;
  /** RFC headers a follow-up needs to stay in its thread. */
  extraHeaders?: string[];
  attachments: OutboundAttachment[];
}

const ascii = /^[\x20-\x7e]+$/;

const workbook = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const byExtension: Record<string, string> = {
  ".pdf": "application/pdf", ".csv": "text/csv", ".txt": "text/plain", ".md": "text/markdown",
  ".markdown": "text/markdown", ".xlsx": workbook, ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
};

/**
 * The type a document goes out as. A file that arrived as an email attachment is stored without a type
 * (application/octet-stream), and a mail client shows that as an unknown file; its name says what it is,
 * and a PDF must also begin like one. A stored type that already says something is kept.
 */
export function documentContentType(filename: string, stored: string, bytes?: Buffer) {
  if (stored && stored !== "application/octet-stream") return stored;
  const dot = filename.lastIndexOf(".");
  const type = dot < 0 ? undefined : byExtension[filename.slice(dot).toLowerCase()];
  if (!type) return "application/octet-stream";
  if (type === "application/pdf" && bytes && bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return "application/octet-stream";
  return type;
}

/** A filename that survives a mail header: printable ASCII, no quoting characters or separators. */
export function safeFilename(value: string) {
  const cleaned = value.replace(/[^\x20-\x7e]/g, "_").replace(/["\\/:;,*?<>|]/g, "_").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, 160) || "document";
}

const wrapped = (bytes: Buffer) => (bytes.toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");

export function buildMessage(input: OutboundMessage) {
  const headers = [`From: ${input.from}`, `To: ${input.to}`, `Subject: ${input.subject}`,
    `Message-ID: ${input.rfcMessageId}`, ...(input.extraHeaders ?? []), "MIME-Version: 1.0"];
  const body = input.bodyText.replace(/\r?\n/g, "\r\n");
  if (!input.attachments.length) {
    const plain = [...headers, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit"];
    if (plain.some((line) => !ascii.test(line))) throw new Error("Inquiry headers are not sendable");
    return Buffer.from(`${plain.join("\r\n")}\r\n\r\n${body}\r\n`, "utf8").toString("base64url");
  }
  const boundary = `pier-${randomUUID()}`;
  if (body.includes(boundary)) throw new Error("Inquiry body collides with its own boundary");
  const mixed = [...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`];
  if (mixed.some((line) => !ascii.test(line))) throw new Error("Inquiry headers are not sendable");
  const parts = [[`--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit",
    "", body].join("\r\n")];
  for (const attachment of input.attachments) {
    parts.push([`--${boundary}`, `Content-Type: ${attachment.contentType}; name="${safeFilename(attachment.filename)}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${safeFilename(attachment.filename)}"`, "",
      wrapped(attachment.bytes)].join("\r\n"));
  }
  const raw = `${mixed.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n--${boundary}--\r\n`;
  return Buffer.from(raw, "utf8").toString("base64url");
}
