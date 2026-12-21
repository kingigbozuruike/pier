/**
 * The exact copy of the live intake card's inspected-body and attestation states. Kept apart from
 * the component so a unit test can pin the labels and sentences a person is asked to trust before
 * one metered interpretation runs; the component renders these very strings.
 */
export const intakeCopy = {
  inspectedFrom: "From",
  inspectedSubject: "Subject",
  bodyDigestLabel: "Body digest",
  decisionConfirmSentence: "I decided against this exact proposal digest. Creating or linking writes the project only; it sends nothing.",
  digestNote: "The digest is filled in only by attesting the body you just read. Nothing is recorded without it.",
  reasonPlaceholder: "Why this decision is right for this message.",
  createPrefillNote: "Project name and job reference come from the interpretation and are editable; check them before creating.",
  attachmentsHeading: "Attachments from the same message",
  attachmentsNote: "Read from this exact message at the same 168-hour retention. The original file is kept only if this intake is decided into a project; nothing is sent.",
  attachmentsUnread: "No text could be read from this file; its name, type, size and digest are kept.",
  /** The provisional caveat, naming the artifact the table was read from. */
  packagesCaveat: (source: string | null) =>
    `Provisional: read from the table in ${source ?? "the message body"}, not verified against a drawing or sheet.`,
  attachmentsInspectNote: "Names, types and sizes only until you record: the text is read then, and each file's digest is pinned with the record.",
  attachmentsOff: "Attachments are not read for this workspace: the attachment gate is off, so only the message body is read.",
  readingsHeading: "Documents read from this message",
  readingsNote: "Each attachment with readable text gets one metered reading. Every package it proposes quotes the line it came from, and a reading whose quote is not in the file is refused whole.",
  readingUnreadable: (reason: string | null) =>
    `Not read: ${(reason ?? "the reading was refused").replace(/\.$/, "")}.`,
  readingNoPackages: "No package in this document is backed by a quote.",
  readingNeeded: (items: string[]) => `Information needed: ${items.join(" ")}`,
  readingReasonOff: "The document reader is off for this workspace, so attachments stay text-only and this card proposes no packages from them.",
  attachmentsCapped: (read: number, declared: number) =>
    `Pier read ${read} of the ${declared} attachments on this message; the rest were not read and are not recorded.`,
  attachmentsTruncated: (limit: number) => `Text cut at ${limit.toLocaleString("en-US")} characters; the rest of this file was not read.`,
  rejectNote: "Reject keeps the message out of every project. Your reason and the digests stay in the expiring pilot store, and the record is deleted when it expires.",
  rejectKeptLine: "No project was created or changed. The headers, digests and interpretation stay in the expiring pilot store until it expires.",
  rejectedHeading: "Rejected intakes",
  rejectedDescription: "Each reject leaves one line with who decided, when and why. The row itself leaves the list.",
  reasons: {
    attestation: "Review the exact proposal digest before deciding.",
    reason: "Give the reason you decided this way.",
  },
} as const;

/**
 * The project inbox's own copy: what the check reads, what a review shows, and the one sentence the
 * operator confirms before the single metered intake. The page never asks for or shows a message id.
 */
export const inboxCopy = {
  checkButton: "Check mail",
  checking: "Checking mail…",
  reviewButton: "Review this message",
  readButton: "Read this message",
  reading: "Reading…",
  recordButton: "Record intake",
  recording: "Recording…",
  reviewNote: "Reads the retained body of this exact message and the parts it declares. Nothing is interpreted and nothing is sent.",
  checkNote: "Checking reads headers only. Nothing is read in full until you review a message.",
  checkScope: "Pier checks the connected mailbox itself, on the button, when this page opens and once a minute while it stays open.",
  emptyTitle: "No project message in this window",
  emptyBody: "When the architect or owner sends the project email to the connected mailbox, Pier finds it here. "
    + "A message stays listed for 24 hours after Pier admits it.",
  rowExpiry: "Expires in",
  confirmSentence: "I read this exact body and these attachments, and I am recording this message once.",
  recordNote: (ledgerMicros: number | null) => "Recording interprets this message once against the pilot ledger"
    + `${ledgerMicros === null ? "" : ` — $6 cap, $${(ledgerMicros / 1_000_000).toFixed(2)} left`}. `
    + "Each attachment with readable text is classified once, and every package it proposes quotes its own line.",
  /** A reply's evidence line, before the operator records it. */
  replyAttribution: (rfcMessageId: string) => `Message-ID read from this message: ${rfcMessageId}`,
  replyConfirmSentence: "This reply is on the thread Pier sent on, from the counterpart, and I am recording it once.",
  replyWarning: "Gmail's authentication of this sender did not pass or was not reported. Recording is still possible, "
    + "but the reply is attributed to this thread's counterpart on thread, sender and reference match alone.",
  noReplyYet: "Pier has not detected a reply on this thread yet. Check the project inbox for new mail.",
  /** A read that failed says what happened and what the operator can do next, in their words. */
  failureConnection: "Pier couldn't open the Gmail connection, so nothing was read. Try again, or check the "
    + "connection under Live pilot.",
  failureNotStored: "This message is no longer stored in Pier, so it can't be reviewed. Check the mailbox and "
    + "press Check mail again.",
  failureUnreadable: "Pier couldn't read this message the way it needs to, so nothing was recorded. Open it in "
    + "Gmail to check what it carries, then try again.",
  failureUnverified: "Pier couldn't confirm its reading against the message text, so nothing was recorded. That "
    + "attempt used part of the pilot ledger. Try again; if it keeps happening, check that the message states "
    + "the project name and job reference.",
  /** A sender Pier cannot vouch for is badged before the operator reads the reason. */
  badgeUnauthenticated: "Sender not authenticated",
  badgeUnapproved: "Sender not approved",
  unverifiedNotice: "Anyone can send to this mailbox. Pier shows this message because it may concern this project, "
    + "and it will only be stored if you record it.",
  /** The by-hand path is a recovery step, named in the operator's words. */
  recoveryLabel: "Link a reply to this inquiry by its Gmail message ID",
  answersInquiry: "the inquiry",
  answersFollowup: "the follow-up Pier sent into this thread",
} as const;

/** The metered-call sentence, with the ledger balance when it is known and what this run reads. */
export function intakeNotice(ledgerMicros: number | null, attachmentsEnabled = false, documentsEnabled = false) {
  const left = ledgerMicros === null ? "" : ` — $6 cap, $${(ledgerMicros / 1_000_000).toFixed(2)} left`;
  if (attachmentsEnabled && documentsEnabled) {
    return `Recording interprets this message once against the pilot ledger${left}. It reads the body, then reads each `
      + "attachment as text and classifies it with the document reader, one metered call per file, and sends nothing.";
  }
  return attachmentsEnabled
    ? `Recording interprets this message once against the pilot ledger${left}. It reads the body and this message's attachments as text only, and sends nothing.`
    : `Recording interprets this message once against the pilot ledger${left}. It reads the body only, fetches no attachment and sends nothing.`;
}

/** Sentence case for a fact key: `project_name` reads `Project name`. */
export function factLabel(field: string) {
  const words = field.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const shortDigest = (value: string) => `${value.slice(0, 8)}…${value.slice(-8)}`;
