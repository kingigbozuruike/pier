import type pg from "pg";
import { requireProject } from "../access";
import type { LiveCounterparty } from "./gmail-live-test";
import type { LiveFollowupEnvelope } from "./gmail-live-followup";
import type { ProcurementBaseline } from "./procurement-forecast";
import type { PackageCode } from "./proposal";
import type { ReplyPackageFacts } from "./reply-facts";
import { liveFollowupCloseTarget, liveReplyFacts } from "./gmail-live-forecast";
import { deriveProcurementForecast } from "./procurement-forecast";
import {
  type ForecastResult, type GcAuditEntry, type GcDecisionView, type GcFollowupView,
  type GcLiveIntakeReadingCitation, type GcLiveIntakeReadingView, type GcLiveIntakeView,
  type GcAcceptStepView, type GcDraftPrefill, type GcInternalRequestView, type GcLiveInquiryView,
  type GcLiveStepsView, type GcPackageView, type GcRevisionView, type GcWorkspaceAdapter,
} from "./workspace-read-model";
import { comparePackage } from "./live-comparison";
import { listRejectedLiveIntakes, listLiveIntakes } from "./gmail-live-intake";
import { listLiveInbox } from "./live-inbox";
import { documentTypeLabels, storedReadingSchema } from "../project-intake/reading";
import { releaseReadiness } from "./release-readiness";
import { replyClock, type ReplyClock } from "./reply-clock";
import { nextAction, packageLabel, packageStatus, sortPackages, type GcFollowupState } from "./workspace-summary";

interface LiveFact {
  field: string;
  state: string;
  evidence: { value?: string | number; quote: string; source: { artifactId: string; providerSourceId: string; location: string } }[];
}

interface LiveBaseline {
  packageCode: PackageCode;
  baseline: ProcurementBaseline;
  reason: string;
  createdBy: string;
  createdAt: string;
  /** The recorded version of this baseline; absent on rows written before a re-baseline existed. */
  version?: number;
}
interface LiveBaselineHistoryEntry {
  version: number;
  baseline: ProcurementBaseline;
  reason: string;
  supersededAt: string;
  supersededReason: string;
  supersededBaselineSha256: string;
}
interface LiveRevision {
  id: string;
  priorRevisionId: string | null;
  registerSha256: string;
  replyMessageId: string;
  evidence: ReplyPackageFacts;
  result: ForecastResult;
  reason: string;
  acceptedBy: string;
  acceptedAt: string;
  /** The baseline version this revision was computed against; absent means the first. */
  baselineVersion?: number;
}
interface InquiryRow {
  id: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain";
  envelope: { from: string; to: string; subject: string; bodyText: string; projectId: string; returnBy?: string | null;
    package?: { code: string; scope: string; needByWeek: number | null }; counterparty?: LiveCounterparty;
    attachments?: { documentId: string; artifactId: string; filename: string; contentType: string; sha256: string;
      byteSize: number }[];
    readiness?: string | null };
  /** The pinned package and directory contact; null only on a row drafted before a contact was required. */
  package_code: string | null;
  contact_id: string | null;
  envelope_sha256: string;
  approved_by: string | null;
  approved_at: Date | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  rfc_message_id: string | null;
  has_register: boolean;
  reviewed_facts: LiveFact[] | null;
  register_sha256: string | null;
  register_reviewed_by: string | null;
  forecast_baseline: LiveBaseline | null;
  baseline_version: number;
  baseline_history: LiveBaselineHistoryEntry[];
  forecast_revisions: LiveRevision[];
  created_at: Date;
  expires_at: Date;
}
interface FollowupRow {
  id: string;
  inquiry_id: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "thread_mismatch" | "uncertain";
  envelope: LiveFollowupEnvelope;
  envelope_sha256: string;
  created_by: string;
  created_at: Date;
  approved_by: string | null;
  approved_at: Date | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  rfc_message_id: string | null;
  forecast_revision_id: string;
}
interface ReplyRow {
  followup_id: string;
  reply: { messageId: string; threadId: string };
  reply_sha256: string;
  created_at: Date;
  reviewed_sha256: string | null;
  reviewed_register: { proposal?: { facts?: LiveFact[] } } | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  resolution: "resolved" | "unresolved" | null;
  note: string | null;
  closed_at: Date | null;
  closed_by: string | null;
}
interface ClosureRow {
  resolution: "resolved" | "unresolved";
  note: string;
  closed_at: Date;
  closed_by: string;
}

const followupState = (row: FollowupRow, reply: ReplyRow | null, closure: ClosureRow | null, tipRevisionId: string | null): GcFollowupState => {
  if (closure) return "closed";
  if (row.status === "uncertain" || row.status === "thread_mismatch") return "open_send_failed_or_uncertain";
  if (row.status !== "provider_accepted") return "not_sent";
  if (!reply) return "awaiting_reply";
  return reply.reviewed_at && tipRevisionId && tipRevisionId !== row.forecast_revision_id
    ? "ready_to_close" : "reply_matched_forecast_unreviewed";
};

function decisionFor(row: FollowupRow, tipRevisionId: string | null, reviewerName: string | null): GcDecisionView {
  return {
    id: row.id,
    status: row.status === "draft" ? "draft" : row.forecast_revision_id === tipRevisionId ? "approved" : "stale",
    payloadSha256: row.envelope_sha256,
    createdAt: row.created_at,
    createdByName: reviewerName ?? "Recorded operator",
    approvedAt: row.approved_at,
    approvedByName: row.approved_by ? reviewerName : null,
    payload: {
      selection: row.envelope.selection, objective: row.envelope.objective,
      subject: row.envelope.subject, body: row.envelope.bodyText,
      ownerName: reviewerName ?? "Recorded owner",
      participant: { name: "Trade counterpart", email: row.envelope.to },
      attachments: 0,
    },
  };
}

function followupFor(row: FollowupRow, reply: ReplyRow | null, closure: ClosureRow | null,
  tipRevisionId: string | null, names: Map<string, string>): GcFollowupView {
  return {
    attemptId: row.id, status: row.status, state: followupState(row, reply, closure, tipRevisionId), transport: "live",
    queuedAt: row.created_at, queuedByName: names.get(row.created_by) ?? "Recorded operator",
    finishedAt: row.provider_message_id ? row.created_at : null,
    providerMessageId: row.provider_message_id, providerThreadId: row.provider_thread_id,
    outcomeReason: row.status === "uncertain" ? "Delivery unknown — do not resend; check Sent mail."
      : row.status === "thread_mismatch" ? "Gmail accepted the message on a different thread. Do not resend." : null,
    replyHref: reply ? `#live-reply-${row.inquiry_id}` : null,
    replyReceivedAt: reply?.created_at ?? null,
    returnBy: row.envelope.returnBy ?? null,
    forecastRevisionId: reply?.reviewed_at && tipRevisionId ? tipRevisionId : null,
    pinnedForecastRevisionId: row.forecast_revision_id,
    closure: closure ? { resolution: closure.resolution, note: closure.note, closedAt: closure.closed_at,
      closedByName: names.get(closure.closed_by) ?? "Recorded operator" } : null,
  };
}

function auditFor(inquiry: InquiryRow, followups: FollowupRow[], followup: FollowupRow | null,
  reply: ReplyRow | null, closure: ClosureRow | null, names: Map<string, string>,
  revisions: LiveRevision[] = []): GcAuditEntry[] {
  const entries: GcAuditEntry[] = [];
  const add = (eventType: string, entityType: string, entityId: string, occurredAt: Date | null, actorId: string | null,
    metadata: Record<string, unknown> = {}) => {
    if (!occurredAt) return;
    entries.push({ id: `${entityId}:${eventType}`, eventType, entityType, entityId,
      actorName: names.get(actorId ?? "") ?? "Recorded operator", occurredAt, metadata });
  };
  add("gc_inquiry.drafted", "gc_inquiry", inquiry.id, inquiry.created_at, null, { envelopeSha256: inquiry.envelope_sha256 });
  add("gc_inquiry.approved", "gc_inquiry", inquiry.id, inquiry.approved_at, inquiry.approved_by,
    { approvalSha256: inquiry.envelope_sha256 });
  add(inquiry.status === "uncertain" ? "gc_inquiry.uncertain" : "gc_inquiry.provider_accepted", "gc_inquiry", inquiry.id,
    inquiry.provider_message_id ? inquiry.approved_at : null, inquiry.approved_by, { envelopeSha256: inquiry.envelope_sha256 });
  for (const attempt of followups) {
    add("gc_decision.drafted", "gc_decision_draft", attempt.id, attempt.created_at, attempt.created_by,
      { payloadSha256: attempt.envelope_sha256 });
    add("gc_decision.approved", "gc_decision_draft", attempt.id, attempt.approved_at, attempt.approved_by,
      { payloadSha256: attempt.envelope_sha256 });
    add(attempt.status === "uncertain" || attempt.status === "thread_mismatch" ? "gc_followup.uncertain" : "gc_followup.provider_accepted",
      "gc_followup_attempt", attempt.id, attempt.provider_message_id || attempt.status === "uncertain" ? attempt.approved_at : null,
      attempt.approved_by, { payloadSha256: attempt.envelope_sha256 });
  }
  if (followup) {
    if (reply) add("gc_trade_reply.matched", "gc_trade_reply", reply.followup_id, reply.created_at, null,
      { snapshotSha256: reply.reply_sha256 });
    add("gc_forecast.revision_accepted", "gc_forecast_revision", followup.id, reply?.reviewed_at ?? null, reply?.reviewed_by ?? null,
      { snapshotSha256: reply?.reviewed_sha256 ?? "" });
    add("gc_followup.closed", "gc_followup_attempt", followup.id, closure?.closed_at ?? null, closure?.closed_by ?? null);
  }
  // Each accepted revision carries its own instants and digest, so the audit export names the
  // actor who accepted the evidence and the baseline version it was computed against.
  for (const revision of revisions) {
    add("gc_forecast.revision_accepted", "gc_forecast_revision", revision.id, new Date(revision.acceptedAt),
      revision.acceptedBy, { snapshotSha256: revision.registerSha256, baselineVersion: revision.baselineVersion ?? 1 });
  }
  return entries.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
}

function jobReferenceFor(inquiry: InquiryRow) {
  const match = /Job reference:\s*([A-Za-z0-9._-]{2,32})/.exec(inquiry.envelope.bodyText ?? "");
  return match ? match[1]! : null;
}

const cited = (facts: LiveFact[] | null | undefined, field: string) => {
  const fact = facts?.find((item) => item.field === field);
  if (!fact || fact.state === "unknown") return "Not provided";
  const values = [...new Set(fact.evidence.flatMap((item) => item.value === undefined ? [] : [String(item.value)]))];
  return values.length ? values.join(" / ") : "Unreadable";
};

/** What an exact acceptance would apply, derived from the reviewed facts and the pinned baseline. */
function acceptView(input: {
  digest: string; priorRevisionId: string | null; replyId: string; receivedAt: Date | null;
  facts: LiveFact[] | null | undefined; baseline: LiveBaseline | null; previousWeek: number | null;
}): GcAcceptStepView | null {
  if (!input.baseline || !input.facts) return null;
  const facts = new Map(input.facts.map((fact) => [fact.field, { ...fact }]));
  const { evidence } = liveReplyFacts(input.baseline.packageCode, input.replyId, facts);
  const forecast = deriveProcurementForecast({ baseline: input.baseline.baseline, current: evidence }).forecast;
  return {
    digest: input.digest, priorRevisionId: input.priorRevisionId, replyId: input.replyId, receivedAt: input.receivedAt,
    citedLeadWeeks: cited(input.facts, "lead_weeks"), citedBasis: cited(input.facts, "lead_basis"),
    certainty: cited(input.facts, "certainty"), nextWeek: forecast?.week ?? null,
    weeksBeyondNeed: forecast?.weeksBeyondNeed ?? null,
    changeFromPreviousWeeks: forecast && input.previousWeek !== null ? forecast.week - input.previousWeek : null,
  };
}

const ascii = (value: string) => value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();

/**
 * The fact a forecast is missing, in the two shapes the chase draft needs: a noun that completes
 * "has no …" and the question form that becomes the draft's next question.
 */
function gapPhrase(unknown: string) {
  if (/lead time is unavailable/i.test(unknown)) return { noun: "lead time", ask: "The current lead time in weeks" };
  if (/basis/i.test(unknown)) {
    return { noun: "lead-time trigger", ask: "The point in the work the lead time runs from" };
  }
  if (/certainty/i.test(unknown)) {
    return { noun: "lead-time certainty", ask: "Whether those figures are an estimate or a commitment" };
  }
  if (/dependency/i.test(unknown)) return { noun: "package dependency", ask: "Whether this package depends on another package" };
  return { noun: "missing fact", ask: "The fact this request was meant to confirm" };
}

/**
 * The chase a request earns once its return-by date has passed and a fact it asked for is still
 * missing. It is only ever a draft a person approves: no timer drafts, schedules or sends
 * anything, and one inquiry carries at most one follow-up, so a chase cannot repeat itself
 * unattended.
 */
function chasePrefill(inquiry: InquiryRow, clock: ReplyClock, name: string, unknowns: readonly string[]):
  GcDraftPrefill | null {
  if (!clock.returnBy || clock.daysBeforeReturnBy === null || clock.daysBeforeReturnBy >= 0) return null;
  if (clock.request !== "inquiry" || !unknowns.length) return null;
  const subject = ascii(name) || "this package";
  const fact = gapPhrase(unknowns[0]!);
  const basis = ascii(inquiry.forecast_baseline?.baseline.leadTimeBasis ?? "");
  const sentOn = inquiry.approved_at ? inquiry.approved_at.toISOString().slice(0, 10) : "earlier";
  return {
    objective: `Confirm the ${subject} ${fact.noun}`,
    selection: fact.ask,
    bodyText: [
      `Following up on the ${subject} request sent ${sentOn}: its return-by date of ${clock.returnBy} has passed,`
        + ` and the record still has no ${fact.noun}.`, "",
      `Could you confirm, for ${subject}:`,
      `1. The current lead time in weeks.`,
      basis ? `2. The point in the work the lead time runs from (“${basis}”).`
        : "2. The point in the work the lead time runs from.",
      "3. Whether those figures are an estimate or a commitment.", "",
      `A short reply is enough. If you cannot answer now, say when you can and we will re-plan.`,
    ].join("\n"),
    basis: `The return-by date ${clock.returnBy} passed and ${fact.noun} is still missing from the record. `
      + "This text is editable and is not sent until you approve this exact draft.",
  };
}

/** Which guarded pilot steps are still actionable, from stored digests only. */
async function stepsFor({ inquiry, followup, reply, binding, db, clock, name, internalRequests }: {
  inquiry: InquiryRow; followup: FollowupRow | null; reply: ReplyRow | null;
  binding: Pick<LiveWorkspaceSource["binding"], "orgId" | "bindingId">; db: pg.Pool;
  clock: ReplyClock; name: string; internalRequests: GcInternalRequestView[];
}): Promise<GcLiveStepsView> {
  // A re-baselined record keeps its older revisions as history; only the current version's
  // revisions can be a forecast, a prior week or an accepted digest.
  const version = inquiry.baseline_version ?? 1;
  const active = inquiry.forecast_revisions.filter((item) => (item.baselineVersion ?? 1) === version);
  const tip = active.at(-1) ?? null;
  const accepted = new Set(active.map((item) => item.registerSha256));
  const hasBaseline = !!inquiry.forecast_baseline;
  const reviewedRegister = !!inquiry.register_reviewed_by && !!inquiry.register_sha256;
  const previousWeek = tip?.result.forecast?.week ?? null;
  const draftFollowup = hasBaseline && reviewedRegister && tip && !followup
    ? { forecastRevisionId: tip.id, prefill: chasePrefill(inquiry, clock, name, tip.result.unknowns),
      to: inquiry.envelope.to, subject: inquiry.envelope.subject } : null;
  const acceptInquiryRevision = hasBaseline && reviewedRegister && inquiry.register_sha256 && !accepted.has(inquiry.register_sha256)
    ? acceptView({ digest: inquiry.register_sha256, priorRevisionId: tip?.id ?? null,
      replyId: (inquiry.envelope.subject ?? "Recorded reply").slice(0, 120), receivedAt: inquiry.created_at,
      facts: inquiry.reviewed_facts, baseline: inquiry.forecast_baseline, previousWeek }) : null;
  const acceptFollowupRevision = hasBaseline && tip && followup?.status === "provider_accepted" && reply?.reviewed_sha256
    && tip.id === followup.forecast_revision_id && !accepted.has(reply.reviewed_sha256)
    ? acceptView({ digest: reply.reviewed_sha256, priorRevisionId: tip.id, replyId: reply.reply.messageId,
      receivedAt: reply.created_at, facts: reply.reviewed_register?.proposal?.facts ?? null, baseline: inquiry.forecast_baseline,
      previousWeek }) : null;
  const readyToClose = !!followup && followup.status === "provider_accepted" && !!reply?.reviewed_at && !!tip
    && tip.id !== followup.forecast_revision_id && !reply.closed_at;
  let closeFollowup: GcLiveStepsView["closeFollowup"] = null;
  if (readyToClose && followup) {
    closeFollowup = await liveFollowupCloseTarget(db, binding, followup.id)
      .then((target) => ({ ...target }))
      .catch(() => null);
  }
  const recordInquiryReply = inquiry.status === "provider_accepted" && !inquiry.has_register ? { refId: inquiry.id } : null;
  const reviewInquiryReply = inquiry.has_register && inquiry.register_sha256 && !inquiry.register_reviewed_by
    ? { refId: inquiry.id, registerSha256: inquiry.register_sha256 } : null;
  const recordFollowupReply = followup?.status === "provider_accepted" && !reply ? { refId: followup.id } : null;
  const reviewFollowupReply = reply && !reply.reviewed_by && followup
    ? { refId: followup.id, replySha256: reply.reply_sha256 } : null;
  const rebaseline = hasBaseline ? { priorBaselineVersion: version,
    currentRequiredWeek: inquiry.forecast_baseline!.baseline.requiredWeek.value } : null;
  // Before a baseline exists there is nothing to accept into: the reply's own figures seed the form,
  // and the release and need-by weeks stay the operator's stated assumptions.
  const citedLead = (inquiry.reviewed_facts ?? []).find((fact) => fact.field === "lead_weeks" && fact.state === "provisional");
  const leadValues = [...new Set((citedLead?.evidence ?? []).flatMap((item) =>
    typeof item.value === "number" ? [item.value] : []))];
  // A baseline copies the reply's lead-time basis verbatim, so it is only offered when the reviewed
  // reply carries exactly one. Offering a step that refuses on submit would be a trap.
  const citedBasis = (inquiry.reviewed_facts ?? []).find((fact) => fact.field === "lead_basis" && fact.state === "provisional");
  const singleBasis = citedBasis?.evidence.length === 1 && typeof citedBasis.evidence[0]?.value === "string";
  const createBaseline = singleBasis && !hasBaseline && reviewedRegister && inquiry.register_sha256
    ? { refId: inquiry.id, registerSha256: inquiry.register_sha256, packageLabel: packageLabel(inquiry.package_code ?? ""),
      prefill: { requiredWeek: inquiry.envelope?.package?.needByWeek ?? null,
        originalLeadWeeks: leadValues.length === 1 ? leadValues[0]! : null } } : null;
  return { draftFollowup, acceptInquiryRevision, acceptFollowupRevision, closeFollowup, rebaseline, createBaseline,
    requestConfirmation: confirmationHint(inquiry), internalRequests,
    recordInquiryReply, recordFollowupReply, reviewInquiryReply, reviewFollowupReply };
}

/**
 * An internal confirmation is warranted when the record itself is ambiguous: a fact the model
 * could not read, a package relationship nobody recorded, or a pinned contact that never was.
 * The suggestion names what is missing; the operator writes the question and picks the person.
 */
function confirmationHint(inquiry: InquiryRow): GcLiveStepsView["requestConfirmation"] {
  const unknownFacts = (inquiry.reviewed_facts ?? []).filter((fact) => fact.state !== "provisional")
    .map((fact) => fact.field);
  const missing = [...new Set([...unknownFacts,
    ...(inquiry.forecast_baseline?.baseline.dependency.kind === "unknown" ? ["dependency"] : []),
    ...(inquiry.contact_id ? [] : ["contact"])])];
  const name = inquiry.forecast_baseline ? packageLabel(inquiry.forecast_baseline.packageCode) : "this package";
  const question = missing.length
    ? `Confirm ${missing.join(", ")} for ${name} before it is released`
    : `Confirm the scope, contact and need-by week for ${name} before it is released`;
  return { suggestedQuestion: ascii(question).slice(0, 1000), missing };
}

type LiveAttachmentRow = { intake_id: string; filename: string; mime_type: string; size_bytes: number;
  sha256: string; read_state: string; extracted_text: string | null; text_truncated: boolean;
  reading: unknown; reading_state: string | null; reading_reason: string | null };

/** Attachment evidence for the intakes this workspace shows, keyed by intake. Text only, never bytes. */
async function attachmentRows(db: pg.Pool, binding: { orgId: string; bindingId: string }, projectId: string) {
  const { rows } = await db.query<LiveAttachmentRow>(
    `select a.intake_id, a.filename, a.mime_type, a.size_bytes, a.sha256, a.read_state, a.extracted_text,
            a.text_truncated, a.reading, a.reading_state, a.reading_reason
       from gc_gmail_live_intake_attachments a join gc_gmail_live_intakes i on i.id = a.intake_id
      where (a.org_id,a.binding_id) = ($1,$2) and a.expires_at > clock_timestamp()
        and i.expires_at > clock_timestamp()
        and (i.decision is null or i.decision <> 'reject' and i.project_id = $3)
      order by a.intake_id, a.position`,
    [binding.orgId, binding.bindingId, projectId],
  );
  const grouped = new Map<string, LiveAttachmentRow[]>();
  for (const row of rows) grouped.set(row.intake_id, [...(grouped.get(row.intake_id) ?? []), row]);
  return grouped;
}

/** The stored reading, reduced to what the card shows: the classification and each cited value. */
function toReadingView(row: LiveAttachmentRow): GcLiveIntakeReadingView | null {
  if (!row.reading_state) return null;
  const parsed = storedReadingSchema.safeParse(row.reading);
  if (row.reading_state === "unreadable" || !parsed.success) {
    return { filename: row.filename, sha256: row.sha256, state: "unreadable", documentType: null,
      documentLabel: null, reason: row.reading_reason ?? "The reading was refused.", packages: [],
      informationNeeded: [] };
  }
  const reading = parsed.data;
  return {
    filename: row.filename, sha256: row.sha256, state: "read", documentType: reading.documentType,
    documentLabel: documentTypeLabels[reading.documentType],
    reason: null,
    packages: reading.packages.map((item) => {
      const citations: GcLiveIntakeReadingCitation[] = [];
      const cite = (field: string, value: { line: number; quote: string } | null, text?: string | null) => {
        if (value) citations.push({ field, line: value.line, quote: value.quote, text: text ?? null });
      };
      cite("scope", item.scope, item.scope?.text);
      cite("quantity", item.quantity, item.quantity ? `${item.quantity.value} ${item.quantity.unit}` : null);
      cite("need-by date", item.needBy, item.needBy?.date ?? (item.needBy?.week ? `week ${item.needBy.week}` : null));
      cite("dependency", item.dependsOn, item.dependsOn?.code);
      cite("readiness", item.readiness, item.readiness?.state);
      return {
        code: item.code, label: item.label,
        scope: item.scope ? item.scope.text ?? item.scope.quote : null,
        quantity: item.quantity ? `${item.quantity.value} ${item.quantity.unit}` : null,
        needBy: item.needBy ? item.needBy.date ?? (item.needBy.week ? `week ${item.needBy.week}` : null) : null,
        dependsOn: item.dependsOn?.code ?? null,
        citations,
      };
    }),
    informationNeeded: reading.informationNeeded,
  };
}

function toLiveIntakeView(row: Awaited<ReturnType<typeof listLiveIntakes>>[number],
  attachments: LiveAttachmentRow[] = []): GcLiveIntakeView {
  return {
    id: row.id,
    source: { messageId: row.source_message_id, threadId: row.headers.threadId, from: row.headers.from,
      subject: row.headers.subject },
    bodySha256: row.body_sha256, proposalSha256: row.proposal_sha256, packagesSha256: row.packages_sha256,
    facts: row.proposal.facts.flatMap((fact) => fact.evidence.map((item) => ({
      field: fact.field, state: fact.state, value: item.value === undefined ? null : String(item.value),
      quote: item.quote, location: `${item.source.providerSourceId} · ${item.source.location}` }))),
    packages: { state: row.packages.state,
      source: row.packages.state === "found" ? row.packages.source ?? null : null,
      reason: row.packages.state === "not_read" ? row.packages.reason : null,
      items: row.packages.state === "found" ? row.packages.packages : [] },
    attachmentDeclared: row.attachment_declared_count,
    readingsSha256: row.readings_sha256,
    readings: attachments.flatMap((item) => toReadingView(item) ?? []),
    attachments: attachments.map((item) => ({ filename: item.filename, mimeType: item.mime_type,
      sizeBytes: item.size_bytes, sha256: item.sha256,
      state: item.read_state === "text_read" ? "text_read" : item.read_state === "unsupported_type"
        ? "unsupported_type" : "unreadable",
      text: item.extracted_text, truncated: item.text_truncated, reason: item.extracted_text ? null
        : item.read_state === "text_read" ? null
          : item.read_state === "unsupported_type" ? `Pier does not read ${item.mime_type} files`
            : `Pier could not read any text from this ${item.mime_type} file` })),
    decision: row.decision ? { kind: row.decision, projectId: row.project_id, reason: row.decision_reason ?? "",
      decidedByName: row.decided_by_name ?? "Recorded operator", decidedAt: row.decided_at ?? new Date() } : null,
    supersedes: row.prior_intake_id ? { id: row.prior_intake_id,
      subject: row.supersedes_subject ?? "Earlier intake on this thread", decidedAt: row.supersedes_decided_at } : null,
    supersededBy: row.superseded_by_id ? { id: row.superseded_by_id,
      subject: row.superseded_by_subject ?? "Later intake on this thread", decidedAt: row.superseded_by_decided_at } : null,
    expiresAt: row.expires_at,
  };
}

export interface LiveWorkspaceSource {
  db: pg.Pool;
  binding: { orgId: string; bindingId: string };
}

export function createLiveWorkspaceAdapter(ctx: LiveWorkspaceSource): GcWorkspaceAdapter {
  return {
    label: "Live Gmail test pilot (expires in 7 days)",
    transport: "live",
    async load(actor, projectId) {
      if (actor.orgId !== ctx.binding.orgId) throw new Error("The Gmail binding belongs to another tenant.");
      const now = new Date();
      const [inquiries, followups, health] = await Promise.all([
        ctx.db.query<InquiryRow>(
          `select id, status, envelope, package_code, contact_id, envelope_sha256, approved_by, approved_at,
                  provider_message_id, provider_thread_id,
                  rfc_message_id, (register is not null) as has_register,
                  (select jsonb_agg(fact) from jsonb_array_elements(register->'proposal'->'facts') as fact) as reviewed_facts,
                  register_sha256, register_reviewed_by, forecast_baseline, baseline_version, baseline_history,
                  forecast_revisions, created_at, expires_at
             from gc_gmail_test_inquiries
            where (org_id,binding_id) = ($1,$2) and project_id = $3 order by created_at desc, id`,
          [ctx.binding.orgId, ctx.binding.bindingId, projectId]),
        ctx.db.query<FollowupRow>(
          `select f.id, f.inquiry_id, f.status, f.envelope, f.envelope_sha256, f.created_by, f.created_at,
                  f.approved_by, f.approved_at, f.provider_message_id, f.provider_thread_id, f.rfc_message_id, f.forecast_revision_id
             from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
            where (f.org_id,f.binding_id) = ($1,$2) and i.project_id = $3 order by f.created_at desc, f.id`,
          [ctx.binding.orgId, ctx.binding.bindingId, projectId]),
        ctx.db.query<{ healthy_at: Date | null }>("select max(healthy_at) as healthy_at from gc_gmail_retention_health"),
      ]);
      const lease = health.rows[0]?.healthy_at ?? null;
      const leaseHealthy = !!lease && lease.getTime() > now.getTime() - 90_000;
      const inquiryIds = inquiries.rows.map((row) => row.id);
      const replies = inquiryIds.length ? (await ctx.db.query<ReplyRow>(
        `select r.followup_id, r.reply, r.reply_sha256, r.created_at, v.reviewed_sha256, v.reviewed_register,
                v.reviewed_by, v.reviewed_at,
                c.resolution, c.note, c.closed_at, c.closed_by
           from gc_gmail_followup_replies r
           join gc_gmail_test_followups f on f.id = r.followup_id
           left join gc_gmail_followup_reviews v on v.reply_id = r.id
           left join gc_gmail_followup_closures c on c.followup_id = f.id
          where (f.org_id,f.binding_id) = ($1,$2) and f.inquiry_id = any($3::uuid[])`,
        [ctx.binding.orgId, ctx.binding.bindingId, inquiryIds])).rows : [];
      const nameIds = [...new Set([
        ...inquiries.rows.flatMap((row) => [row.approved_by, row.register_reviewed_by]),
        ...followups.rows.flatMap((row) => [row.created_by, row.approved_by, row.envelope.source.ownerId]),
        ...replies.flatMap((row) => [row.reviewed_by, row.closed_by]),
      ].filter((id): id is string => !!id))];
      const names = new Map<string, string>(nameIds.length ? (await ctx.db.query<{ id: string; display_name: string }>(
        "select id, display_name from users where id = any($1::uuid[])", [nameIds])).rows
        .map((row) => [row.id, row.display_name]) : []);
      // A run may ask a second, narrower question on the same inquiry. The rows arrive newest first,
      // so the first one seen for an inquiry is the current follow-up and the rest are its history.
      const followupByInquiry = new Map<string, FollowupRow>();
      for (const row of followups.rows) if (!followupByInquiry.has(row.inquiry_id)) followupByInquiry.set(row.inquiry_id, row);
      const allFollowupsByInquiry = new Map<string, FollowupRow[]>();
      for (const row of followups.rows) {
        allFollowupsByInquiry.set(row.inquiry_id, [...(allFollowupsByInquiry.get(row.inquiry_id) ?? []), row]);
      }
      const replyByFollowup = new Map(replies.map((row) => [row.followup_id, row]));
      // Internal confirmations are questions to project members, never email; an open one is part of
      // the package's state, so the register and the package card show it on the same read.
      const requestRows = leaseHealthy ? (await ctx.db.query<{
        id: string; inquiry_id: string | null; question: string; missing_facts: string[]; assignee_name: string | null;
        due_on: string; status: "open" | "answered" | "withdrawn"; created_at: Date }>(
        `select r.id, r.inquiry_id, r.question, r.missing_facts, u.display_name as assignee_name,
                to_char(r.due_on, 'YYYY-MM-DD') as due_on, r.status, r.created_at
           from gc_internal_requests r left join users u on u.id = r.assignee_id
          where (r.org_id, r.binding_id) = ($1,$2) and r.project_id = $3 and r.expires_at > clock_timestamp()
          order by r.status, r.due_on, r.created_at`, [ctx.binding.orgId, ctx.binding.bindingId, projectId])).rows : [];
      const requestsByInquiry = new Map<string, GcInternalRequestView[]>();
      for (const row of requestRows) {
        if (!row.inquiry_id) continue;
        requestsByInquiry.set(row.inquiry_id, [...(requestsByInquiry.get(row.inquiry_id) ?? []), {
          id: row.id, question: row.question, missingFacts: row.missing_facts,
          assigneeName: row.assignee_name ?? "Recorded project member", dueOn: row.due_on, status: row.status,
          createdAt: row.created_at }]);
      }
      const packages: GcPackageView[] = [];
      for (const inquiry of inquiries.rows) {
        const followup = followupByInquiry.get(inquiry.id) ?? null;
        const reply = followup ? replyByFollowup.get(followup.id) ?? null : null;
        const closure = reply && reply.resolution && reply.closed_at && reply.closed_by
          ? { resolution: reply.resolution, note: reply.note ?? "", closed_at: reply.closed_at, closed_by: reply.closed_by }
          : null;
        // A lapsed pilot row, or an unhealthy retention lease, means the retained evidence may already be gone.
        // Suppress forecast, evidence, recipient and body in the read model itself; the sweeper is not instant.
        const expired = !leaseHealthy || inquiry.expires_at.getTime() <= now.getTime();
        const baselineRow = expired ? null : inquiry.forecast_baseline;
        const version = inquiry.baseline_version ?? 1;
        const revisions = (expired ? [] : inquiry.forecast_revisions).map((revision, index): GcRevisionView => {
          const lead = revision.evidence.leadWeeks;
          const source = lead.state !== "conflicting" ? lead.source : null;
          return {
            id: revision.id, ordinal: index, replyId: revision.replyMessageId, snapshotSha256: revision.registerSha256,
            reason: revision.reason, acceptedAt: new Date(revision.acceptedAt),
            acceptedByName: names.get(revision.acceptedBy) ?? "Recorded operator",
            result: revision.result, evidence: revision.evidence,
            baselineVersion: revision.baselineVersion ?? 1,
            reply: { id: revision.replyMessageId, receivedAt: new Date(revision.acceptedAt),
              senderAddress: "Recorded Gmail reply", href: followup ? `#live-reply-${inquiry.id}` : `#inquiry-${inquiry.id}` },
            sources: source ? [{ role: "attachment", artifactId: source.artifactId, providerSourceId: source.providerSourceId,
              filename: source.providerSourceId, sha256: revision.registerSha256 }] : [],
          };
        });
        // Revisions accepted against an earlier baseline stay visible as history, never as the forecast.
        const active = revisions.filter((revision) => revision.baselineVersion === version);
        const current = active.at(-1) ?? null;
        const prior = active.at(-2) ?? null;
        const tipRevisionId = current?.id ?? null;
        const forecast = current?.result.forecast ?? null;
        const status = packageStatus({ hasBaseline: !!baselineRow,
          forecast: forecast ? { week: forecast.week, weeksBeyondNeed: forecast.weeksBeyondNeed } : null,
          dependency: baselineRow?.baseline?.dependency?.kind ?? null, expiresAt: inquiry.expires_at, now });
        const decision = followup && !expired
          ? decisionFor(followup, tipRevisionId, names.get(followup.approved_by ?? followup.created_by) ?? null) : null;
        const followupView = followup && !expired ? followupFor(followup, reply, closure, tipRevisionId, names) : null;
        const audit = auditFor(inquiry, allFollowupsByInquiry.get(inquiry.id) ?? [], followup, reply, closure, names,
          expired ? [] : inquiry.forecast_revisions);
        const inquiryView: GcLiveInquiryView = {
          id: inquiry.id, status: inquiry.status, envelope: expired ? null : inquiry.envelope, sha256: inquiry.envelope_sha256,
          approvedAt: inquiry.approved_at, approvedByName: inquiry.approved_by ? names.get(inquiry.approved_by) ?? null : null,
          sent: !expired && inquiry.provider_message_id ? { messageId: inquiry.provider_message_id,
            threadId: inquiry.provider_thread_id ?? "", rfcMessageId: inquiry.rfc_message_id } : null,
          registerReviewed: !expired && !!inquiry.register_reviewed_by, expiresAt: inquiry.expires_at, expired,
        };
        // Only a request the counterpart actually received has a clock: a draft, approved, sending or
        // uncertain inquiry asked nobody for anything, so it reads "nothing sent" instead of a countdown.
        const followupSent = followupView?.status === "provider_accepted" && !!followupView.returnBy;
        const inquirySent = !expired && inquiry.status === "provider_accepted";
        // Pilot rows keep no separate reply receipt instant, so the clock uses the recorded acceptance instant.
        const clock = followupSent
          ? replyClock({ request: "followup", returnBy: followupView.returnBy, replyReceivedAt: followupView.replyReceivedAt,
            now, sent: true })
          : replyClock({ request: "inquiry", returnBy: inquirySent ? inquiry.envelope.returnBy ?? null : null,
            replyReceivedAt: inquirySent ? current?.reply.receivedAt ?? null : null, now, sent: inquirySent });
        const name = baselineRow?.baseline ? packageLabel(baselineRow.packageCode) : "Trade package (not yet interpreted)";
        // A pilot row whose stored baseline is incomplete offers no steps: a step needs a real
        // baseline to recompute against, and one malformed row must not take the whole page down.
        // A row with none at all keeps them, since recording a reply comes first.
        const steps = expired || (inquiry.forecast_baseline !== null && !inquiry.forecast_baseline.baseline) ? null
          : await stepsFor({ inquiry, followup, reply, binding: ctx.binding, db: ctx.db, clock, name,
            internalRequests: requestsByInquiry.get(inquiry.id) ?? [] });
        const certainty = current?.evidence.certainty;
        const readiness = baselineRow?.baseline ? releaseReadiness({
          baseline: baselineRow.baseline,
          revision: current ? { forecast: current.result.forecast, unknowns: current.result.unknowns,
            certainty: certainty?.state === "found" ? certainty.value : null } : null,
          decision: decision ? { status: decision.status, approvedAt: decision.approvedAt,
            approvedByName: decision.approvedByName } : null,
          followup: followupView ? { state: followupView.state, closureResolution: closure?.resolution ?? null } : null,
          clock,
        }) : null;
        packages.push({
          id: inquiry.id,
          name,
          code: baselineRow?.baseline ? baselineRow.packageCode ?? null : null,
          codeVerified: !!baselineRow?.baseline,
          sourceLabel: "Live Gmail pilot register", jobReference: jobReferenceFor(inquiry), status,
          needByWeek: baselineRow?.baseline?.requiredWeek?.value ?? null,
          clock, readiness, cited: null,
          nextAction: nextAction({ status, decision: decision?.status ?? null, followup: followupView?.state ?? null,
            weeksBeyondNeed: forecast?.weeksBeyondNeed ?? null, closureResolution: closure?.resolution ?? null, clock }),
          baseline: baselineRow?.baseline ? { id: `live-baseline-${inquiry.id}`, baseline: baselineRow.baseline,
            reason: baselineRow.reason, createdAt: new Date(baselineRow.createdAt),
            createdByName: names.get(baselineRow.createdBy) ?? "Recorded operator", version,
            history: (expired ? [] : inquiry.baseline_history ?? []).slice().reverse().map((entry) => ({
              version: entry.version, requiredWeek: entry.baseline.requiredWeek.value, reason: entry.reason,
              supersededAt: new Date(entry.supersededAt), supersededReason: entry.supersededReason })) } : null,
          revisions, current, prior, decision, followup: followupView, audit, inquiry: inquiryView, steps,
        });
      }
      // One comparison per package code, over the inquiries this workspace already read. The inquiry's
      // own pinned package groups it, so two contacts quoting steel compare before any baseline exists.
      const packageKey = (row: InquiryRow) => row.package_code
        ?? row.forecast_baseline?.packageCode ?? null;
      const comparisonByCode = new Map<string, ReturnType<typeof comparePackage>>();
      for (const code of new Set(inquiries.rows.flatMap((row) => packageKey(row) ? [packageKey(row)!] : []))) {
        comparisonByCode.set(code, comparePackage(inquiries.rows.filter((row) => packageKey(row) === code)
          .map((row) => ({
            id: row.id, recipient: row.envelope.to, counterparty: row.envelope.counterparty ?? null,
            reviewed: !!row.register_reviewed_by, facts: row.reviewed_facts ?? [],
          }))));
      }
      for (const pkg of packages) {
        const row = inquiries.rows.find((item) => item.id === pkg.id);
        const code = row ? packageKey(row) : null;
        if (code) pkg.comparison = comparisonByCode.get(code);
      }
      const project = await requireProject(ctx.db, actor, projectId);
      const intakeCtx = { db: ctx.db, binding: ctx.binding } as never;
      const attachments = leaseHealthy ? await attachmentRows(ctx.db, ctx.binding, projectId) : new Map();
      const liveIntakes: GcLiveIntakeView[] = leaseHealthy
        ? (await listLiveIntakes(intakeCtx, projectId)).map((row) => toLiveIntakeView(row, attachments.get(row.id) ?? []))
        : [];
      // A rejected intake belongs to no project, so its one-line audit record is shared by the workspace.
      const rejectedIntakes = leaseHealthy
        ? (await listRejectedLiveIntakes(intakeCtx)).map((row) => toLiveIntakeView(row, attachments.get(row.id) ?? []))
        : [];
      // The inbox rows stay under the same lease as everything else here, so an unhealthy lease
      // withholds them rather than showing a queue the page could not then act on. The inbox is this
      // mailbox owner's own correspondence: the read is scoped to the signed-in operator, exactly as
      // the pilot store scopes a mailbox to the user who connected it.
      const liveInbox = await listLiveInbox({ db: ctx.db, binding: ctx.binding, ownerUserId: actor.userId }, projectId);
      const label = leaseHealthy ? "Live Gmail test pilot (expires in 7 days)"
        : "Live Gmail test pilot (message text not kept: mail retention is not running)";
      return {
        label, transport: "live",
        project,
        packages: sortPackages(packages), audit: packages.flatMap((pkg) => pkg.audit)
          .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()).slice(0, 100),
        liveIntakes, rejectedIntakes, liveInbox,
        expiresAt: inquiries.rows.reduce<Date | null>((earliest, row) =>
          !earliest || row.expires_at < earliest ? row.expires_at : earliest, null), asOf: now,
      };
    },
  };
}
