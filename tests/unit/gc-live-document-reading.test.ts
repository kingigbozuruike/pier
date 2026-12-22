import { expect, it, vi } from "vitest";

/** The document reader settles against the one aggregate ledger; these tests never touch it. */
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async () => "reservation",
  releaseInterpretationBudget: async () => undefined,
  haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined,
}));

import type { LiveAttachment } from "../../src/server/gc-intake/live-attachments";
import { readLiveDocuments, readingsDigest } from "../../src/server/gc-intake/live-document-reading";
import { avery } from "../integration/helpers";

const envelope = (value: unknown) => ({
  id: "msg_reading", type: "message", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn",
  content: [{ type: "text", text: JSON.stringify(value) }],
  usage: { input_tokens: 60, output_tokens: 20 },
});

const provider = (reply: unknown) => ({ kind: "anthropic-messages" as const, messages: vi.fn(async () => envelope(reply)) });

const textAttachment = (filename: string, text: string): LiveAttachment => ({
  state: "text_read", filename, mimeType: "text/csv", sizeBytes: text.length, sha256: "a".repeat(64),
  text, textSha256: "b".repeat(64), truncated: false,
});

const schedule = "Package,Required on site\nswitchgear,2027-09-20";

it("reads each readable attachment once and keeps the citation the model gave", async () => {
  const messages = provider({
    document_type: "schedule", project: { name: null, job_reference: null, location: null, owner: null,
      architect: null, start_date: null },
    packages: [{ label: "Main switchgear", code: "switchgear",
      need_by: { line: 2, quote: "switchgear,2027-09-20", date: "2027-09-20" } }],
    information_needed: [],
  });
  const readings = await readLiveDocuments(avery, [
    textAttachment("schedule.csv", schedule),
    { state: "unsupported_type", filename: "floor-plan.png", mimeType: "image/png", sizeBytes: 12,
      sha256: "c".repeat(64), reason: "No text can be read from image/png" },
  ], { enabled: true, provider: messages });

  // The unreadable file is not sent to the model: only one metered call runs for two attachments.
  expect(messages.messages).toHaveBeenCalledTimes(1);
  expect(readings).toMatchObject([{ state: "read", filename: "schedule.csv",
    reading: { documentType: "schedule", packages: [{ code: "switchgear",
      needBy: { date: "2027-09-20", quote: "switchgear,2027-09-20", line: 2 } }] } }]);
  expect(readingsDigest(readings)).toMatch(/^[0-9a-f]{64}$/);
});

it("drops the fact whose quote is not in the document and keeps the rest of the reading", async () => {
  const readings = await readLiveDocuments(avery, [textAttachment("schedule.csv", schedule)],
    { enabled: true, provider: provider({ document_type: "schedule", project: {},
      packages: [{ label: "Main switchgear", code: "switchgear",
        need_by: { line: 1, quote: "Not a line of this document", date: "2027-09-20" } }] }) });
  expect(readings).toHaveLength(1);
  expect(readings[0]).toMatchObject({ state: "read", filename: "schedule.csv",
    reading: { packages: [{ code: "switchgear", needBy: null }] } });
  expect(readings[0]!.state === "read" ? readings[0]!.reading.dropped?.join(" ") : "").toMatch(/quote/i);
  expect(readingsDigest(readings)).toMatch(/^[0-9a-f]{64}$/);
});

it("keeps a reading that nothing in it could be checked for as its reason, not as half a project", async () => {
  const readings = await readLiveDocuments(avery, [textAttachment("schedule.csv", schedule)],
    { enabled: true, provider: provider({ document_type: "schedule",
      project: { name: { line: 1, quote: "A project that is not in this file" } }, packages: [] }) });
  expect(readings[0]).toMatchObject({ state: "unreadable", filename: "schedule.csv" });
  expect(readings[0]!.state === "unreadable" ? readings[0]!.reason : "").toMatch(/checked against the document/i);
});

it("pins nothing when the reader is off, and changes the digest when a reading changes", async () => {
  expect(readingsDigest([])).toBeNull();
  await expect(readLiveDocuments(avery, [textAttachment("schedule.csv", schedule)], { enabled: false }))
    .rejects.toThrow(/switched off/);

  const twoReadings = (date: string) => [{ state: "read" as const, filename: "schedule.csv",
    sha256: "a".repeat(64), model: "claude-haiku-4-5", readingSha256: date,
    reading: { model: "claude-haiku-4-5", documentType: "schedule" as const,
      project: { name: null, jobReference: null, location: null, owner: null, architect: null, startDate: null },
      packages: [], informationNeeded: [] } }];
  expect(readingsDigest(twoReadings("d".repeat(64)))).not.toBe(readingsDigest(twoReadings("e".repeat(64))));
});
