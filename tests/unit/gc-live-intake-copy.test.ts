import { expect, it } from "vitest";
import { factLabel, inboxCopy, intakeCopy, intakeNotice, shortDigest } from "../../src/components/gc-intake/live-intake-copy";

/**
 * The project-inbox and reading states need a real Gmail read to render, so their copy is pinned
 * here instead: the labels a person relies on before one metered interpretation runs, and the
 * sentences that say what that call does and does not do.
 */
it("pins the inbox's own words: it checks the mailbox and never asks for a message id", () => {
  expect(inboxCopy.checkButton).toBe("Check mail");
  expect(inboxCopy.checkNote).toBe("Checking reads headers only. Nothing is read in full until you review a message.");
  expect(inboxCopy.reviewButton).toBe("Review this message");
  expect(inboxCopy.recordButton).toBe("Record intake");
  expect(inboxCopy.emptyTitle).toBe("No project message in this window");
  expect(inboxCopy.emptyBody).toContain("A message stays listed for 24 hours after Pier admits it.");
  // Nothing on this path names a provider id as something a person does: it is checked, not typed.
  expect([inboxCopy.checkNote, inboxCopy.reviewNote, inboxCopy.confirmSentence].join(" ")).not.toMatch(/paste|message id/i);
});

it("names every state a person cannot see rendered: the failures, the risk badges and the answers line", () => {
  // A failed read has to say what happened and what to do, not which internal call refused.
  expect(inboxCopy.failureConnection)
    .toBe("Pier couldn't open the Gmail connection, so nothing was read. Try again, or check the connection "
      + "under Live pilot.");
  expect(inboxCopy.failureNotStored)
    .toBe("This message is no longer stored in Pier, so it can't be reviewed. Check the mailbox and "
      + "press Check mail again.");
  expect(inboxCopy.badgeUnauthenticated).toBe("Sender not authenticated");
  expect(inboxCopy.badgeUnapproved).toBe("Sender not approved");
  expect(inboxCopy.unverifiedNotice).toMatch(/^Anyone can send to this mailbox\./);
  expect(inboxCopy.recoveryLabel).toBe("Link a reply to this inquiry by its Gmail message ID");
  expect(inboxCopy.answersInquiry).toBe("the inquiry");
  expect(inboxCopy.answersFollowup).toBe("the follow-up Pier sent into this thread");
  // None of these may read as an internal diagnostic or an unqualified approval.
  for (const value of [inboxCopy.failureConnection, inboxCopy.failureNotStored, inboxCopy.recoveryLabel]) {
    expect(value).not.toMatch(/credential|retained|provider|168h/i);
  }
});

it("pins the intake's review copy, its cost line and that nothing is sent", () => {
  expect(inboxCopy.confirmSentence)
    .toBe("I read this exact body and these attachments, and I am recording this message once.");
  expect(inboxCopy.recordNote(5_820_000))
    .toBe("Recording interprets this message once against the pilot ledger — $6 cap, $5.82 left. "
      + "Each attachment with readable text is classified once, and every package it proposes quotes its own line.");
  expect(inboxCopy.recordNote(null)).not.toContain("left");
  expect(intakeCopy.inspectedFrom).toBe("From");
  expect(intakeCopy.bodyDigestLabel).toBe("Body digest");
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
  expect(inboxCopy.replyConfirmSentence)
    .toBe("This reply is on the thread Pier sent on, from the counterpart, and I am recording it once.");
  expect(inboxCopy.replyWarning).toMatch(/did not pass/);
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

it("turns a failed read into the operator's next step, and leaves a real refusal alone", async () => {
  const { inboxFailure } = await import("../../src/server/gc-intake/operator-failure");
  const copy = await import("../../src/components/gc-intake/live-intake-copy");
  expect(inboxFailure(new Error("Gmail credential could not be opened")).message)
    .toBe(copy.inboxCopy.failureConnection);
  expect(inboxFailure(new Error("Gmail provider unavailable")).message).toBe(copy.inboxCopy.failureConnection);
  expect(inboxFailure(new Error("Gmail message is not retained for review")).message)
    .toBe(copy.inboxCopy.failureNotStored);
  expect(inboxFailure(new Error("That inbox row has expired. Check the mailbox again…")).message)
    .toBe(copy.inboxCopy.failureNotStored);
  // A refusal that is the operator's own error keeps its own words, and stays a conflict.
  const refusal = inboxFailure(new Error("The exact body does not match the retained message"));
  expect(refusal.message).toBe("The exact body does not match the retained message");
  expect(refusal.conflict).toBe(false);
  expect(inboxFailure(new Error("This message is already recorded as a live intake")).conflict).toBe(true);
});
