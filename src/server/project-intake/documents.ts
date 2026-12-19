import { readAttachmentText } from "../gc-intake/attachment-text";

/**
 * A project document is one of the files a GC already has: an owner program, a schematic
 * narrative, specification sections, a preliminary schedule, or a package/material list. This
 * reads the text a person could read out of it and says so when there is none. It classifies
 * nothing and extracts nothing; the model reading does that, against this text.
 */
export const workbookMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const projectDocumentExtensions = [".csv", ".tsv", ".txt", ".md", ".markdown", ".pdf", ".xlsx"] as const;
export const maxProjectDocumentBytes = 10 * 1024 * 1024;

export type DocumentText =
  | { state: "text_read"; text: string; textSha256: string; truncated: boolean }
  | { state: "unreadable"; reason: string };

/** The readable kind of a document, from its own bytes; the file name never decides the type. */
export function documentMimeType(bytes: Buffer): "application/pdf" | typeof workbookMime | "text/plain" | null {
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) return workbookMime;
  if (bytes.length && !bytes.includes(0)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return "text/plain";
    } catch {
      return null;
    }
  }
  return null;
}

export async function readDocumentText(bytes: Buffer): Promise<DocumentText> {
  if (!bytes.length) return { state: "unreadable", reason: "The file is empty" };
  if (bytes.length > maxProjectDocumentBytes) return { state: "unreadable", reason: "The file is larger than the 10 MB limit" };
  const mimeType = documentMimeType(bytes);
  if (!mimeType) return { state: "unreadable", reason: "No text can be read from this file" };
  const read = await readAttachmentText({ mimeType, bytes });
  if (read.state !== "text_read") return { state: "unreadable", reason: read.reason };
  return { state: "text_read", text: read.text, textSha256: read.textSha256, truncated: read.truncated };
}

/** The numbered lines the model is asked to cite, exactly as read from the document. */
export const documentLines = (text: string) => text.split("\n");
