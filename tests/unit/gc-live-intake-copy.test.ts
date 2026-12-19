import { expect, it } from "vitest";
import { factLabel, intakeCopy, intakeNotice, shortDigest } from "../../src/components/gc-intake/live-intake-copy";

/**
 * The inspected-body and attested states need a real Gmail read to render, so their copy is pinned
 * here instead: the labels a person relies on before one metered interpretation runs, and the
 * sentences that say what that call does and does not do.
 */
it("pins the inspected-message block: sender, subject, Message-ID, thread and body digest", () => {
  expect(intakeCopy.inspectedFrom).toBe("From");
  expect(intakeCopy.inspectedSubject).toBe("Subject");
  expect(intakeCopy.messageIdLabel).toBe("Message-ID");
  expect(intakeCopy.threadLabel).toBe("thread");
  expect(intakeCopy.bodyDigestLabel).toBe("Body digest");
});

it("pins the attestation copy, its cost line and that nothing is sent", () => {
  expect(intakeCopy.attestButton).toBe("Attest this exact body");
  expect(intakeCopy.attested).toBe("Body digest attested.");
  expect(intakeCopy.attestSentence)
    .toBe("Attesting pins this body digest. The interpretation reads this text once; it fetches no attachment and sends nothing.");
  expect(intakeCopy.confirmSentence)
    .toBe("I reviewed this exact message. This reads the body only, fetches no attachment and sends nothing.");
  expect(intakeNotice(5_820_000))
    .toBe("Recording interprets this message once against the pilot ledger — $6 cap, $5.82 left. "
      + "It reads the body only, fetches no attachment and sends nothing.");
  expect(intakeNotice(null)).toContain("reads the body only, fetches no attachment and sends nothing");
  expect(intakeNotice(null)).not.toContain("left");
  expect(intakeNotice(6_000_000, true))
    .toBe("Recording interprets this message once against the pilot ledger — $6 cap, $6.00 left. "
      + "It reads the body and this message's attachments as text only, and sends nothing.");
  expect(intakeNotice(6_000_000, true, true))
    .toBe("Recording interprets this message once against the pilot ledger — $6 cap, $6.00 left. "
      + "It reads the body, then reads each attachment as text and classifies it with the document reader, "
      + "one metered call per file, and sends nothing.");
});

it("pins what a reading shows: the classification, the citation and the refusal reason", () => {
  expect(intakeCopy.readingsHeading).toBe("Documents read from this message");
  expect(intakeCopy.readingsNote).toMatch(/quotes the line it came from/);
  expect(intakeCopy.readingUnreadable("The reading cited a line that is not in the document."))
    .toBe("Not read: The reading cited a line that is not in the document.");
  expect(intakeCopy.readingNoPackages).toBe("No package in this document is backed by a quote.");
  expect(intakeCopy.readingNeeded(["A duration."])).toBe("Information needed: A duration.");
  expect(intakeCopy.readingReasonOff).toMatch(/attachments stay text-only/);
  expect(intakeCopy.attachmentsNote).not.toMatch(/no attachment is interpreted/);
});

it("keeps the decision honest: a digest attestation, an empty reason and an editable identity", () => {
  expect(intakeCopy.decisionConfirmSentence)
    .toBe("I decided against this exact proposal digest. Creating or linking writes the project only; it sends nothing.");
  expect(intakeCopy.reasonPlaceholder).not.toMatch(/Reviewed the exact proposal/);
  expect(intakeCopy.createPrefillNote).toMatch(/editable/);
  expect(intakeCopy.reasons.attestation).toBe("Review the exact proposal digest before deciding.");
  expect(intakeCopy.reasons.wrongMessageId).toBe("Use the Gmail message ID, not a subject, link or search text.");
  expect(intakeCopy.reasons.reason).toBe("Give the reason you decided this way.");
});

it("says what an attachment read is and is not", () => {
  expect(intakeCopy.attachmentsHeading).toBe("Attachments from the same message");
  expect(intakeCopy.attachmentsNote)
    .toBe("Read from this exact message at the same 168-hour retention. The original file is kept only if this "
      + "intake is decided into a project; nothing is sent.");
  expect(intakeCopy.attachmentsUnread).toBe("No text could be read from this file; its name, type, size and digest are kept.");
});

it("never hides a short, cut or switched-off attachment read", () => {
  expect(intakeCopy.attachmentsOff)
    .toBe("Attachments are not read for this workspace: the attachment gate is off, so only the message body is read.");
  expect(intakeCopy.attachmentsCapped(5, 7))
    .toBe("Pier read 5 of the 7 attachments on this message; the rest were not read and are not recorded.");
  expect(intakeCopy.attachmentsTruncated(32768))
    .toBe("Text cut at 32,768 characters; the rest of this file was not read.");
});

it("says a reject leaves a line and what the expiring store keeps", () => {
  expect(intakeCopy.rejectedHeading).toBe("Rejected intakes");
  expect(intakeCopy.rejectedDescription)
    .toBe("Each reject leaves one line with who decided, when and why. The row itself leaves the list.");
  expect(intakeCopy.rejectKeptLine)
    .toBe("No project was created or changed. The headers, digests and interpretation stay in the expiring pilot store until it expires.");
  expect(intakeCopy.rejectNote).toContain("deleted when it expires");
});

it("reads fact keys and digests the way the card shows them", () => {
  expect(factLabel("project_name")).toBe("Project name");
  expect(factLabel("job_reference")).toBe("Job reference");
  expect(shortDigest("c".repeat(64))).toBe("cccccccc…cccccccc");
});
