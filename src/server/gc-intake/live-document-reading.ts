import { z } from "zod";
import type { Actor } from "../actor";
import { ReadingRefused, readDocumentWithModel, readingOrder, type DocumentReading } from "../project-intake/reading";
import { canonicalHash } from "../sourcing/canonical";
import type { AnthropicMessages } from "./model-interpretation";
import type { LiveAttachment } from "./live-attachments";

/**
 * One document reading per attachment the deterministic text reader could read. This is the same
 * metered reader the GC project intake uses — the same model, prompt, validation and aggregate
 * ledger — so a message that arrives with an owner program, a schematic or a schedule proposes the
 * same cited packages an upload would. Nothing is interpreted from a file whose text could not be
 * read, and a reading the reader refuses is kept as its reason, never as a partial result.
 */
export type LiveDocumentReading =
  | { state: "read"; filename: string; sha256: string; model: string; reading: DocumentReading; readingSha256: string }
  | { state: "unreadable"; filename: string; sha256: string; reason: string };

/**
 * The digest the decision pins over the ordered readings it reviewed. No readings means no digest,
 * so an intake recorded with the document reader off keeps exactly the decision it had before.
 */
export function readingsDigest(readings: LiveDocumentReading[]) {
  if (!readings.length) return null;
  return canonicalHash(readings.map((item) => item.state === "read"
    ? { filename: item.filename, sha256: item.sha256, state: item.state, readingSha256: item.readingSha256 }
    : { filename: item.filename, sha256: item.sha256, state: item.state, reason: item.reason }));
}

/**
 * Read every readable attachment, one metered call each, in the order the message lists them. A
 * refusal is recorded against that file and the run continues: one unreadable attachment must not
 * cost the operator the other four.
 */
export async function readLiveDocuments(actor: Actor, attachments: LiveAttachment[],
  options?: { enabled?: boolean; provider?: AnthropicMessages }): Promise<LiveDocumentReading[]> {
  const readable = attachments.flatMap((item, index) => item.state === "text_read" ? [{ item, index }] : []);
  // The documents that list the packages go first, so the ones that only describe them use the same codes.
  const order = [...readable].sort((left, right) =>
    readingOrder(left.item.filename) - readingOrder(right.item.filename) || left.index - right.index);
  const results = new Map<number, LiveDocumentReading>();
  const known: string[] = [];
  for (const { item, index } of order) {
    if (item.state !== "text_read") continue;
    try {
      const { reading } = await readDocumentWithModel(actor, item.filename, item.text, { ...options, knownCodes: known });
      for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
      results.set(index, { state: "read", filename: item.filename, sha256: item.sha256, model: reading.model,
        reading, readingSha256: canonicalHash(reading) });
    } catch (error) {
      if (error instanceof ReadingRefused || error instanceof z.ZodError) {
        results.set(index, { state: "unreadable", filename: item.filename, sha256: item.sha256,
          reason: error.message.slice(0, 300) });
        continue;
      }
      throw error;
    }
  }
  return readable.map(({ index }) => results.get(index)!);
}
