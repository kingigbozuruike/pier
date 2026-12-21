import { requireProject, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { getPool, type Db } from "../db/pool";
import { readDecisionDraft } from "./decision-approval";
import type { LiveInboxView } from "./live-inbox";
import { readFollowupState } from "./followup-result";
import { deriveProcurementForecast, type ProcurementBaseline } from "./procurement-forecast";
import type { PackageCode } from "./proposal";
import { releaseReadiness, type ReleaseReadiness } from "./release-readiness";
import { replyClock, returnByDate, type ReplyClock } from "./reply-clock";
import type { SupplierComparison } from "./supplier-comparison";
import type { ReplyPackageFacts } from "./reply-facts";
import {
  nextAction as summarizeNextAction, packageLabel, packageStatus, sortPackages,
  type GcFollowupState, type GcPackageStatus,
} from "./workspace-summary";

export type ForecastResult = ReturnType<typeof deriveProcurementForecast>;

export type GcTransport = "live" | "simulated";

export interface GcSourceLink {
  role: "email" | "attachment";
  artifactId: string;
  providerSourceId: string;
  filename: string;
  sha256: string;
}

export interface GcReplyRef {
  id: string;
  receivedAt: Date;
  senderAddress: string;
  href: string;
}

export interface GcRevisionView {
  id: string;
  ordinal: number;
  replyId: string;
  snapshotSha256: string;
  reason: string;
  acceptedAt: Date;
  acceptedByName: string;
  result: ForecastResult;
  evidence: ReplyPackageFacts;
  /** Which recorded baseline version this revision was computed against; the first is 1. */
  baselineVersion: number;
  reply: GcReplyRef;
  sources: GcSourceLink[];
}

export interface GcDecisionPayload {
  selection: string;
  objective: string;
  subject: string;
  body: string;
  ownerName: string;
  participant: { name: string; email: string };
  attachments: number;
}

export interface GcDecisionView {
  id: string;
  status: "draft" | "approved" | "stale";
  payloadSha256: string;
  createdAt: Date;
  createdByName: string;
  approvedAt: Date | null;
  approvedByName: string | null;
  payload: GcDecisionPayload;
}

export interface GcFollowupView {
  attemptId: string;
  status: string;
  state: GcFollowupState;
  transport: GcTransport;
  queuedAt: Date;
  queuedByName: string;
  finishedAt: Date | null;
  providerMessageId: string | null;
  providerThreadId: string | null;
  outcomeReason: string | null;
  replyHref: string | null;
  /** When the matched reply reached this record, so the clock can state it against the return-by date. */
  replyReceivedAt: Date | null;
  /** Return-by date the follow-up itself asked for, frozen when the request was drafted. */
  returnBy: string | null;
  /** The accepted revision produced by the matched reply, when one exists. */
  forecastRevisionId: string | null;
  /** The revision the exact draft was pinned to at approval time. */
  pinnedForecastRevisionId: string | null;
  closure: { resolution: "resolved" | "unresolved"; note: string; closedAt: Date; closedByName: string } | null;
}

export interface GcLiveInquiryView {
  id: string;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain";
  /** Null once the pilot row lapsed: the exact message, recipient and body are no longer read. */
  envelope: { from: string; to: string; subject: string; bodyText: string; projectId: string; returnBy?: string | null;
    /** The package and directory contact the approved digest pins; absent on an older unpinned row. */
    package?: { code: string; scope: string; needByWeek: number | null };
    counterparty?: { id: string; trade: string; company: string; address: string };
    /** The exact documents this inquiry carries, as the approval pinned them. */
    attachments?: { filename: string; contentType: string; byteSize: number; sha256: string }[];
    /** How far the design had developed when the inquiry was drafted. */
    readiness?: string | null } | null;
  sha256: string;
  approvedAt: Date | null;
  approvedByName: string | null;
  sent: { messageId: string; threadId: string; rfcMessageId: string | null } | null;
  registerReviewed: boolean;
  expiresAt: Date;
  /** True when this row's evidence is no longer readable (lapsed row or unhealthy retention lease). */
  expired: boolean;
}

/**
 * The guarded pilot steps that still have durable semantics in this database and can be
 * driven from the browser. Each entry carries the exact digest the operator must attest;
 * a step absent here is either done, stale, or still a CLI-only step.
 */
export interface GcLiveStepsView {
  /**
   * Draft the follow-up from the current accepted revision (no provider or model call). When the
   * request is past its return-by date the step prefills a context-specific chase for exact human
   * approval; nothing is sent, scheduled or repeated on a timer.
   */
  draftFollowup: { forecastRevisionId: string; prefill: GcDraftPrefill | null;
    /** The counterpart and subject the approved envelope will carry, so the dialog can name them. */
    to: string; subject: string } | null;
  /**
   * Record the first forecast baseline from the reviewed reply: the operator supplies the release and
   * need-by assumptions, the cited lead time is prefilled. Nothing is accepted into a forecast until it
   * exists, so this is the one step between a reviewed reply and a week.
   */
  createBaseline: { refId: string; registerSha256: string; packageLabel: string;
    prefill: { requiredWeek: number | null; originalLeadWeeks: number | null } } | null;
  /** Change the need-by date, appending a new baseline version and keeping the last as history. */
  rebaseline: { priorBaselineVersion: number; currentRequiredWeek: number } | null;
  /** Raise one internal confirmation request for a project member about an ambiguous fact. */
  requestConfirmation: { suggestedQuestion: string; missing: string[] } | null;
  /** Open internal confirmation requests recorded for this package. */
  internalRequests: GcInternalRequestView[];
  /** Accept the reviewed reply as the next forecast revision. */
  acceptInquiryRevision: GcAcceptStepView | null;
  /** Accept the reviewed follow-up reply as the next forecast revision. */
  acceptFollowupRevision: GcAcceptStepView | null;
  /** Close the follow-up against the exact stored assessment digest. */
  closeFollowup: { assessmentSha256: string; forecastRevisionId: string; resolvable: boolean } | null;
  /** Record the correlated reply that has not been read yet (needs the read and model gates). */
  recordInquiryReply: { refId: string } | null;
  recordFollowupReply: { refId: string } | null;
  /** Review a recorded reply against its exact digest; the row id travels with it. */
  reviewInquiryReply: { refId: string; registerSha256: string } | null;
  reviewFollowupReply: { refId: string; replySha256: string } | null;
}

/** What an exact acceptance would apply, so the dialog can show the evidence and its effect. */
export interface GcAcceptStepView {
  digest: string;
  priorRevisionId: string | null;
  replyId: string;
  receivedAt: Date | null;
  citedLeadWeeks: string;
  citedBasis: string;
  certainty: string;
  nextWeek: number | null;
  weeksBeyondNeed: number | null;
  changeFromPreviousWeeks: number | null;
}

/** What an exact acceptance would apply, so the dialog can show the evidence and its effect. */
export interface GcAcceptStepView {
  digest: string;
  priorRevisionId: string | null;
  replyId: string;
  receivedAt: Date | null;
  citedLeadWeeks: string;
  citedBasis: string;
  certainty: string;
  nextWeek: number | null;
  weeksBeyondNeed: number | null;
  changeFromPreviousWeeks: number | null;
}

/** A proposed follow-up body, offered as an editable draft and never sent on its own. */
export interface GcDraftPrefill {
  objective: string;
  selection: string;
  bodyText: string;
  /** Why this draft was proposed: the unanswered request and the fact it asks about. */
  basis: string;
}

export interface GcInternalRequestView {
  id: string;
  question: string;
  missingFacts: string[];
  assigneeName: string;
  dueOn: string;
  status: "open" | "answered" | "withdrawn";
  createdAt: Date;
}

export interface GcPackageView {
  /** Stable register identity, not a package code. */
  id: string;
  name: string;
  code: PackageCode | null;
  /** True only when this row's facts are backed by that canonical package code. */
  codeVerified: boolean;
  sourceLabel: string;
  /** The job reference recorded in the evidence, when rows differ only by job. */
  jobReference: string | null;
  status: GcPackageStatus;
  needByWeek: number | null;
  /** Where the package's current request stands against its own return-by date. */
  clock: ReplyClock;
  /** Live pilot only: prices across independent counterparties, or why they cannot be compared. */
  comparison?: SupplierComparison;
  nextAction: string;
  /** The release-readiness record for this package, or null when no baseline is recorded. */
  readiness: ReleaseReadiness | null;
  /** What the project's own documents propose for this package, when the register came from them. */
  cited: GcCitedPackage | null;
  baseline: { id: string; baseline: ProcurementBaseline; reason: string; createdAt: Date; createdByName: string;
    /** The recorded baseline version; 1 unless the need-by date was re-baselined. */
    version?: number;
    /** Earlier baseline versions, newest first, kept as history after a re-baseline. */
    history?: GcBaselineHistoryEntry[] } | null;
  revisions: GcRevisionView[];
  current: GcRevisionView | null;
  prior: GcRevisionView | null;
  decision: GcDecisionView | null;
  followup: GcFollowupView | null;
  audit: GcAuditEntry[];
  /** Present only for a pilot-backed package: the exact initial inquiry and its receipt. */
  inquiry: GcLiveInquiryView | null;
  /** Present only for a pilot-backed package whose evidence is still readable. */
  steps: GcLiveStepsView | null;
}

/** The document line behind a package row, as the reading cited it. */
export interface GcCitedPackage {
  needByDate: string | null;
  needByWeek: number | null;
  dependsOn: string | null;
  readiness: string | null;
  documents: { document: string; line: number; quote: string }[];
}

export interface GcBaselineHistoryEntry {
  version: number;
  requiredWeek: number;
  reason: string;
  supersededAt: Date;
  supersededReason: string;
}

export interface GcAuditEntry {
  id: string;
  eventType: string;
  entityType: string;
  entityId: string;
  actorName: string;
  occurredAt: Date;
  metadata: Record<string, unknown>;
}

/** One live, body-only intake in the expiring pilot store: evidence, its deterministic package read and the decision. */
export interface GcLiveIntakeReadingCitation {
  field: string;
  line: number;
  quote: string;
  /** The value the document states inside the quote, when it states one. */
  text: string | null;
}
export interface GcLiveIntakeReadingPackage {
  code: string;
  label: string;
  scope: string | null;
  quantity: string | null;
  needBy: string | null;
  dependsOn: string | null;
  citations: GcLiveIntakeReadingCitation[];
}
export interface GcLiveIntakeReadingView {
  filename: string;
  sha256: string;
  state: "read" | "unreadable";
  documentType: string | null;
  documentLabel: string | null;
  reason: string | null;
  packages: GcLiveIntakeReadingPackage[];
  informationNeeded: string[];
}

export interface GcLiveIntakeView {
  id: string;
  source: { messageId: string; threadId: string; from: string; subject: string };
  /** The earlier intake on the same thread this record replaces, when the operator recorded one. */
  supersedes: { id: string; subject: string; decidedAt: Date | null } | null;
  /** The newer intake on the same thread that replaces this record, when one exists. */
  supersededBy: { id: string; subject: string; decidedAt: Date | null } | null;
  bodySha256: string;
  proposalSha256: string;
  /** The deterministic package read the decision also pins, so a later scan cannot be substituted. */
  packagesSha256: string;
  facts: { field: string; state: string; value: string | null; quote: string; location: string }[];
  packages: {
    state: "found" | "not_read";
    /** The artifact the table came from, so the card can name it instead of saying "the body". */
    source: string | null;
    reason: string | null;
    items: { code: string; scope: string | null; needByWeek: number | null; dependsOn: string | null; location: string }[];
  };
  /** The message's own attachment parts, reduced to text or an explicit reason; never the bytes. */
  attachments: { filename: string; mimeType: string; sizeBytes: number; sha256: string;
    state: "text_read" | "unsupported_type" | "unreadable"; text: string | null; reason: string | null;
    truncated: boolean }[];
  /** How many attachment parts the message declared, so a capped read is never silently short. */
  attachmentDeclared: number;
  /** The digest the decision pins over the readings the operator reviewed; null when none were read. */
  readingsSha256: string | null;
  /** One reading per attachment the document reader classified, with the packages it cited. */
  readings: GcLiveIntakeReadingView[];
  decision: { kind: "create" | "link" | "reject"; projectId: string | null; reason: string;
    decidedByName: string; decidedAt: Date } | null;
  expiresAt: Date;
}

export interface GcWorkspace {
  label: string;
  transport: GcTransport;
  project: ProjectRef;
  packages: GcPackageView[];
  audit: GcAuditEntry[];
  /** Live pilot only: undecided intakes and the ones already linked to this project. */
  liveIntakes?: GcLiveIntakeView[];
  /** Live pilot only: the messages the mailbox check admitted, and when it last ran. */
  liveInbox?: LiveInboxView;
  /** Live pilot only: rejected intakes kept as a one-line audit record until the row expires. */
  rejectedIntakes?: GcLiveIntakeView[];
  /** When the project's documents propose packages the register does not hold yet, how many. */
  proposedFromDocuments?: { count: number; intakeHref: string } | null;
  /** Null when the source records never expire (canonical tables). */
  expiresAt: Date | null;
  asOf: Date;
}

/**
 * Read-only source of the GC workspace. The canonical adapter binds the immutable
 * forecast, decision, follow-through and audit records in this database. A later
 * slice can add a live adapter over the expiring pilot store without changing the
 * workspace screen or its view types; such an adapter reports its own transport
 * mode and expiry so the screen can render "Live" and "Expired" states.
 */
export interface GcWorkspaceAdapter {
  readonly label: string;
  readonly transport: GcTransport;
  load(actor: Actor, projectId: string): Promise<GcWorkspace>;
}

interface RegisteredPackage {
  id: string;
  label: string;
  package_code: PackageCode | null;
  code_verified: boolean;
  source_label: string;
  source: "manual" | "documents";
  baseline_id: string | null;
  need_by_date: string | null;
  need_by_week: number | null;
  depends_on: string | null;
  readiness: string | null;
  documents: unknown;
}

interface BaselineRow {
  id: string;
  intake_id: string;
  inquiry_id: string;
  return_by: string | null;
  inquiry_sent: boolean;
  package_code: PackageCode;
  baseline: ProcurementBaseline;
  reason: string;
  created_at: Date;
  created_by_name: string;
}

interface RevisionRow {
  id: string;
  ordinal: number;
  reply_id: string;
  reply_sha256: string;
  evidence: ReplyPackageFacts;
  result: ForecastResult;
  reason: string;
  accepted_at: Date;
  accepted_by_name: string;
}

interface ReplyRow {
  id: string;
  received_at: Date;
  sender_address: string;
}

interface SourceRow extends GcSourceLink {
  reply_id: string;
}

const CANONICAL_LABEL = "Canonical project records";

async function readAudit(db: Db, actor: Actor, projectId: string): Promise<GcAuditEntry[]> {
  const { rows } = await db.query<{ id: string; event_type: string; entity_type: string; entity_id: string;
    actor_name: string; occurred_at: Date; metadata: Record<string, unknown> }>(
    `select e.id::text, e.event_type, e.entity_type, e.entity_id, u.display_name as actor_name,
            e.occurred_at, e.metadata
       from audit_events e join users u on u.id = e.actor_user_id
      where e.org_id = $1 and e.project_id = $2 and e.event_type like 'gc!_%' escape '!'
      order by e.occurred_at desc, e.id desc limit 100`,
    [actor.orgId, projectId],
  );
  return rows.map((row) => ({ id: row.id, eventType: row.event_type, entityType: row.entity_type,
    entityId: row.entity_id, actorName: row.actor_name, occurredAt: row.occurred_at, metadata: row.metadata }));
}

async function readRevisions(db: Db, actor: Actor, baselineId: string) {
  const { rows } = await db.query<RevisionRow>(
    `with recursive chain as (
       select r.*, 0 as ordinal from gc_forecast_revisions r
        where r.org_id = $1 and r.baseline_id = $2 and r.prior_revision_id is null
       union all
       select r.*, c.ordinal + 1 from gc_forecast_revisions r
         join chain c on r.org_id = c.org_id and r.baseline_id = c.baseline_id and r.prior_revision_id = c.id
     )
     select c.id, c.ordinal, c.reply_id, c.reply_sha256, c.evidence, c.result, c.reason, c.accepted_at,
            u.display_name as accepted_by_name
       from chain c join users u on u.id = c.accepted_by order by c.ordinal`,
    [actor.orgId, baselineId],
  );
  if (!rows.length) return [] as GcRevisionView[];
  const replyIds = rows.map((row) => row.reply_id);
  const [replies, sources] = await Promise.all([
    db.query<ReplyRow>(
      `select r.id, r.received_at, r.sender_address from gc_trade_replies r
        where r.org_id = $1 and r.id = any($2::uuid[])`, [actor.orgId, replyIds]),
    db.query<SourceRow>(
      `select s.reply_id, s.role, s.artifact_id as "artifactId", s.provider_source_id as "providerSourceId",
              a.original_filename as "filename", a.sha256
         from gc_trade_reply_sources s join artifacts a on a.org_id = s.org_id and a.id = s.artifact_id
        where s.org_id = $1 and s.reply_id = any($2::uuid[]) order by s.reply_id, s.role desc, s.provider_source_id`,
      [actor.orgId, replyIds]),
  ]);
  const replyById = new Map(replies.rows.map((row) => [row.id, row]));
  return rows.flatMap((row) => {
    const reply = replyById.get(row.reply_id);
    if (!reply) return [];
    return [{
      id: row.id, ordinal: row.ordinal, replyId: row.reply_id, snapshotSha256: row.reply_sha256,
      reason: row.reason, acceptedAt: row.accepted_at, acceptedByName: row.accepted_by_name,
      result: row.result, evidence: row.evidence, baselineVersion: 1,
      reply: { id: reply.id, receivedAt: reply.received_at, senderAddress: reply.sender_address,
        href: `/gc-intake/replies/${reply.id}` },
      sources: sources.rows.filter((source) => source.reply_id === row.reply_id).map((source) => ({
        role: source.role, artifactId: source.artifactId, providerSourceId: source.providerSourceId,
        filename: source.filename, sha256: source.sha256 })),
    }];
  });
}

async function readLatestDecision(db: Db, actor: Actor, projectId: string, baselineId: string): Promise<GcDecisionView | null> {
  const { rows } = await db.query<{ id: string }>(
    `select d.id from gc_decision_drafts d where d.org_id = $1 and d.project_id = $2 and d.baseline_id = $3
       and not exists (select 1 from gc_decision_drafts n
                        where n.org_id = d.org_id and n.baseline_id = d.baseline_id and n.prior_draft_id = d.id)`,
    [actor.orgId, projectId, baselineId],
  );
  const draftId = rows[0]?.id;
  if (!draftId) return null;
  const { draft, status } = await readDecisionDraft(db, actor, projectId, baselineId, draftId);
  const stored = draft as typeof draft & { created_at: Date; created_by: string };
  const payload = draft.payload as { selection: string; objective: string; subject: string; body: string;
    ownerId: string; participant: { name: string; email: string }; attachments: unknown[] };
  const [approval, people] = await Promise.all([
    db.query<{ approvedByName: string; approvedAt: Date }>(
      `select u.display_name as "approvedByName", a.approved_at as "approvedAt"
         from gc_decision_approvals a join users u on u.id = a.approved_by
        where a.org_id = $1 and a.baseline_id = $2 and a.draft_id = $3 and a.payload_sha256 = $4`,
      [actor.orgId, baselineId, draftId, draft.payload_sha256]),
    db.query<{ id: string; displayName: string }>(
      `select u.id, u.display_name as "displayName" from users u where u.id = any($1::uuid[])`,
      [[stored.owner_id, stored.created_by]]),
  ]);
  const owner = people.rows.find((person) => person.id === stored.owner_id);
  const creator = people.rows.find((person) => person.id === stored.created_by);
  return {
    id: draft.id, status, payloadSha256: draft.payload_sha256, createdAt: stored.created_at,
    createdByName: creator?.displayName ?? "Recorded operator",
    approvedAt: approval.rows[0]?.approvedAt ?? null, approvedByName: approval.rows[0]?.approvedByName ?? null,
    payload: { selection: payload.selection, objective: payload.objective, subject: payload.subject, body: payload.body,
      ownerName: owner?.displayName ?? "Recorded owner", participant: payload.participant,
      attachments: Array.isArray(payload.attachments) ? payload.attachments.length : 0 },
  };
}

async function readLatestFollowup(db: Db, actor: Actor, baselineId: string): Promise<GcFollowupView | null> {
  const { rows } = await db.query<{ id: string; queued_at: Date; queued_by_name: string; project_id: string }>(
    `select a.id, a.queued_at, a.project_id, u.display_name as queued_by_name
       from gc_followup_attempts a join users u on u.id = a.queued_by
      where a.org_id = $1 and a.baseline_id = $2 order by a.queued_at desc, a.id limit 1`,
    [actor.orgId, baselineId],
  );
  const attempt = rows[0];
  if (!attempt) return null;
  const state = await readFollowupState(db, actor, attempt.project_id, attempt.id);
  const closure = state.closure
    ? (await db.query<{ resolution: "resolved" | "unresolved"; note: string; closed_at: Date; closed_by_name: string }>(
      `select c.resolution, c.note, c.closed_at, u.display_name as closed_by_name
         from gc_followup_closures c join users u on u.id = c.closed_by
        where c.org_id = $1 and c.attempt_id = $2`, [actor.orgId, attempt.id])).rows[0] ?? null
    : null;
  return {
    attemptId: attempt.id, status: state.attempt.status, state: state.state as GcFollowupState,
    transport: "simulated",
    queuedAt: attempt.queued_at, queuedByName: attempt.queued_by_name,
    finishedAt: state.attempt.finished_at, providerMessageId: state.attempt.provider_message_id,
    providerThreadId: state.attempt.provider_thread_id, outcomeReason: state.attempt.outcome_reason,
    replyHref: state.reply ? `/gc-intake/replies/${state.reply.id}` : null,
    replyReceivedAt: state.reply?.stored_at ?? null,
    returnBy: state.attempt.status === "provider_accepted" && state.attempt.finished_at
      ? returnByDate(state.attempt.finished_at) : null,
    forecastRevisionId: state.revision?.id ?? null,
    pinnedForecastRevisionId: null,
    closure: closure ? { resolution: closure.resolution, note: closure.note, closedAt: closure.closed_at,
      closedByName: closure.closed_by_name } : null,
  };
}

async function readBaselinePackage(db: Db, actor: Actor, projectId: string, baselineId: string) {
  const { rows: [row] } = await db.query<BaselineRow>(
    `select b.id, o.intake_id, b.inquiry_id, o.envelope->>'returnBy' as return_by,
            o.status = 'provider_accepted' as inquiry_sent, b.package_code, b.baseline,
            b.reason, b.created_at, u.display_name as created_by_name
       from gc_forecast_baselines b
       join gc_inquiry_outbox o on o.org_id = b.org_id and o.project_id = b.project_id and o.id = b.inquiry_id
       join users u on u.id = b.created_by
      where b.org_id = $1 and b.project_id = $2 and b.id = $3`,
    [actor.orgId, projectId, baselineId],
  );
  if (!row) return null;
  const revisions = await readRevisions(db, actor, row.id);
  const [decision, followup] = await Promise.all([
    readLatestDecision(db, actor, projectId, row.id),
    readLatestFollowup(db, actor, row.id),
  ]);
  return {
    baseline: { id: row.id, baseline: row.baseline, reason: row.reason, createdAt: row.created_at,
      createdByName: row.created_by_name },
    intakeId: row.intake_id, inquiryId: row.inquiry_id, returnBy: row.return_by, inquirySent: row.inquiry_sent,
    revisions, current: revisions.at(-1) ?? null, prior: revisions.at(-2) ?? null, decision, followup,
  };
}

/** The latest request that was actually sent, so the clock never describes an unsent draft. */
function requestClock(data: BaselinePackage | null, now: Date): ReplyClock {
  if (!data) return replyClock({ now });
  const followup = data.followup;
  if (followup?.status === "provider_accepted" && followup.returnBy) {
    return replyClock({ request: "followup", returnBy: followup.returnBy, replyReceivedAt: followup.replyReceivedAt,
      now, sent: true });
  }
  return replyClock({ request: "inquiry", returnBy: data.returnBy,
    replyReceivedAt: data.current?.reply.receivedAt ?? null, now, sent: data.inquirySent });
}

type BaselinePackage = NonNullable<Awaited<ReturnType<typeof readBaselinePackage>>>;

function buildPackage(input: {
  id: string; name: string; code: PackageCode | null; codeVerified: boolean; sourceLabel: string;
  cited?: GcCitedPackage | null;
  jobReference?: string | null;
  data: BaselinePackage | null; expiresAt: Date | null; now: Date; audit: GcAuditEntry[];
}): GcPackageView {
  const { data } = input;
  const forecast = data?.current?.result.forecast ?? null;
  const status = packageStatus({
    hasBaseline: !!data,
    forecast: forecast ? { week: forecast.week, weeksBeyondNeed: forecast.weeksBeyondNeed } : null,
    dependency: data?.baseline.baseline.dependency.kind ?? null,
    expiresAt: input.expiresAt, now: input.now,
  });
  const clock = requestClock(data, input.now);
  const certainty = data?.current?.evidence.certainty;
  const readiness = data ? releaseReadiness({
    baseline: data.baseline.baseline,
    revision: data.current ? { forecast: data.current.result.forecast, unknowns: data.current.result.unknowns,
      certainty: certainty?.state === "found" ? certainty.value : null } : null,
    decision: data.decision ? { status: data.decision.status, approvedAt: data.decision.approvedAt,
      approvedByName: data.decision.approvedByName } : null,
    followup: data.followup ? { state: data.followup.state, closureResolution: data.followup.closure?.resolution ?? null } : null,
    clock,
  }) : null;
  const action = summarizeNextAction({ status, decision: data?.decision?.status ?? null,
    followup: data?.followup?.state ?? null, weeksBeyondNeed: forecast?.weeksBeyondNeed ?? null,
    closureResolution: data?.followup?.closure?.resolution ?? null, clock });
  const ids = new Set<string>([input.id]);
  if (data) {
    for (const item of [data.baseline.id, data.intakeId, data.inquiryId, data.decision?.id, data.followup?.attemptId]) {
      if (item) ids.add(item);
    }
    for (const revision of data.revisions) ids.add(revision.id);
  }
  return {
    id: input.id, name: input.name, code: input.code, codeVerified: input.codeVerified, sourceLabel: input.sourceLabel,
    jobReference: input.jobReference ?? null, status,
    needByWeek: data?.baseline.baseline.requiredWeek.value ?? input.cited?.needByWeek ?? null,
    cited: input.cited ?? null,
    clock, nextAction: action, readiness,
    baseline: data?.baseline ?? null, revisions: data?.revisions ?? [], current: data?.current ?? null,
    prior: data?.prior ?? null, decision: data?.decision ?? null, followup: data?.followup ?? null,
    audit: input.audit.filter((entry) => ids.has(entry.entityId)
      || (data && (entry.metadata.baselineId === data.baseline.id || entry.metadata.inquiryId === data.inquiryId))),
    inquiry: null,
    steps: null,
  };
}

export const canonicalGcWorkspace: GcWorkspaceAdapter = {
  label: CANONICAL_LABEL,
  transport: "simulated",
  async load(actor, projectId) {
    const db = getPool();
    const project = await requireProject(db, actor, projectId);
    const now = new Date();
    const [registered, audit] = await Promise.all([
      db.query<RegisteredPackage>(
        `select r.id, r.label, r.package_code, r.code_verified, r.source_label, b.id as baseline_id, r.source,
                to_char(r.need_by_date, 'YYYY-MM-DD') as need_by_date, r.need_by_week, r.depends_on,
                r.readiness, r.documents
           from gc_package_register r
           left join gc_forecast_baselines b on b.org_id = r.org_id and b.project_id = r.project_id
             and b.package_code = r.package_code
          where r.org_id = $1 and r.project_id = $2 order by r.label`,
        [actor.orgId, projectId]),
      readAudit(db, actor, projectId),
    ]);
    const fallback = await db.query<{ id: string; package_code: PackageCode }>(
      `select b.id, b.package_code from gc_forecast_baselines b
        where b.org_id = $1 and b.project_id = $2
          and not exists (select 1 from gc_package_register r
                           where r.org_id = b.org_id and r.project_id = b.project_id and r.package_code = b.package_code)
        order by b.package_code`,
      [actor.orgId, projectId],
    );
    const entries: { id: string; name: string; code: PackageCode | null; codeVerified: boolean;
      sourceLabel: string; baselineId: string | null; cited: GcCitedPackage | null }[] = [
      ...registered.rows.map((row) => ({ id: row.id, name: row.label, code: row.package_code,
        codeVerified: row.code_verified, sourceLabel: row.source_label, baselineId: row.baseline_id,
        // Only a row this project's documents proposed carries that provenance.
        cited: row.source !== "documents" ? null : {
          needByDate: row.need_by_date, needByWeek: row.need_by_week, dependsOn: row.depends_on,
          readiness: row.readiness,
          documents: Array.isArray(row.documents) ? (row.documents as GcCitedPackage["documents"]) : [],
        } })),
      ...fallback.rows.map((row) => ({ id: row.id, name: packageLabel(row.package_code), code: row.package_code,
        codeVerified: true, sourceLabel: "Canonical forecast baseline", baselineId: row.id, cited: null })),
    ];
    const packages = sortPackages(await Promise.all(entries.map(async (entry) => buildPackage({
      id: entry.id, name: entry.name, code: entry.code, codeVerified: entry.codeVerified,
      sourceLabel: entry.sourceLabel, cited: entry.cited,
      data: entry.baselineId ? await readBaselinePackage(db, actor, projectId, entry.baselineId) : null,
      expiresAt: null, now, audit,
    }))));
    return { label: CANONICAL_LABEL, transport: "simulated", project, packages, audit, expiresAt: null, asOf: now };
  },
};

export async function loadGcWorkspace(actor: Actor, projectId: string,
  adapter: GcWorkspaceAdapter = canonicalGcWorkspace): Promise<GcWorkspace> {
  return adapter.load(actor, projectId);
}
