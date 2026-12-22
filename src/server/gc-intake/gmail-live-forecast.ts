import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { canonicalHash } from "../sourcing/canonical";
import type { LiveContext } from "./gmail-live-test";
import { deriveProcurementForecast, type ProcurementBaseline } from "./procurement-forecast";
import { assessProcurementOptions, type OptionAssessmentInput } from "./option-assessment";
import type { PackageCode, SourcePointer } from "./proposal";
import type { ReplyFact, ReplyPackageFacts } from "./reply-facts";

const text = z.string().trim().min(1).max(1000);
const week = z.number().int().min(0).max(10000);
const assumption = z.strictObject({ kind: z.literal("assumption"), value: week, rationale: text });
const baselineInput = z.strictObject({
  packageCode: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  timeBasis: z.strictObject({ unit: z.literal("project_week"), origin: text }),
  startWeek: assumption, requiredWeek: assumption, originalLeadWeeks: assumption,
  dependency: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("sequential"), rationale: text }),
    z.strictObject({ kind: z.literal("overlap"), weeks: week, rationale: text }),
    z.strictObject({ kind: z.literal("unknown"), rationale: text }),
  ]),
  reason: text,
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);

type RegisterFact = {
  field: string; state: string; qualification?: string; conditional?: boolean;
  evidence: { value?: string | number; quote: string; source: Omit<SourcePointer, "location"> & { location: string } }[];
};
interface Row {
  id: string; project_id: string; expires_at: Date; status: string;
  register: { messageId: string; proposal: { facts: RegisterFact[] } } | null;
  register_sha256: string | null; register_reviewed_by: string | null;
  forecast_baseline: StoredBaseline | null; forecast_baseline_sha256: string | null; forecast_revisions: Revision[];
  baseline_version: number;
}
interface StoredBaseline { packageCode: PackageCode; baseline: ProcurementBaseline; reason: string; createdBy: string; createdAt: string; sourceRegisterSha256: string; version?: number }
interface Revision {
  id: string; priorRevisionId: string | null; registerSha256: string; replyMessageId: string; evidence: ReplyPackageFacts;
  supplierAssertions?: RegisterFact[];
  qualifications: Record<string, string>; conditionalLead?: boolean; result: ReturnType<typeof deriveProcurementForecast>; reason: string;
  acceptedBy: string; acceptedAt: string;
  /** The baseline version this revision was computed against; absent on revisions written before one advanced. */
  baselineVersion?: number;
}

/** Only the current baseline version's revisions can be a tip, a prior week or an accepted digest. */
function currentVersionRevisions(row: Row) {
  const version = row.baseline_version ?? 1;
  return { version, revisions: row.forecast_revisions.filter((item) => (item.baselineVersion ?? 1) === version) };
}

type ReadScope = Pick<LiveContext, "db" | "binding">;

async function load(ctx: ReadScope, id: string, lock: boolean, db: { query: LiveContext["db"]["query"] } = ctx.db) {
  const { rows } = await db.query<Row>(
    `select id, project_id, expires_at, status, register, register_sha256, register_reviewed_by, forecast_baseline,
            forecast_baseline_sha256, forecast_revisions, baseline_version
       from gc_gmail_test_inquiries
      where id = $1 and (org_id,binding_id) = ($2,$3) and expires_at > clock_timestamp() + interval '10 minutes'${lock ? " for update" : ""}`,
    [z.uuid().parse(id), ctx.binding.orgId, ctx.binding.bindingId]);
  if (!rows[0]) throw new Error("Inquiry unavailable for forecast");
  return rows[0];
}

function reviewedFacts(row: Row, registerSha256: string) {
  if (!row.register || row.register_sha256 !== registerSha256 || !row.register_reviewed_by || canonicalHash(row.register) !== registerSha256) {
    throw new Error("Register is not reviewed with that exact digest");
  }
  return { messageId: row.register.messageId, facts: new Map(row.register.proposal.facts.map((fact) => [fact.field, fact])) };
}

function pointer(fact: RegisterFact | undefined, fallback: string): SourcePointer {
  const source = fact?.evidence[0]?.source;
  return source ? { artifactId: source.artifactId, providerSourceId: source.providerSourceId, location: source.location }
    : { artifactId: `gmail:register`, providerSourceId: fallback, location: "No cited span" };
}

function mapFact<T extends string | number>(fact: RegisterFact | undefined, fallback: string, accept: (value: unknown) => T | null): ReplyFact<T> {
  const source = pointer(fact, fallback);
  if (!fact || fact.state === "unknown") return { state: "missing", source };
  const values = fact.evidence.flatMap((item) => {
    const value = accept(item.value);
    return value === null ? [] : [{ value, source: pointer({ ...fact, evidence: [item] }, fallback) }];
  });
  const distinct = [...new Map(values.map((item) => [item.value, item])).values()];
  if (fact.state === "conflicting" && distinct.length > 1) return { state: "conflicting", alternatives: distinct };
  if (fact.state === "provisional" && distinct.length === 1 && values.length === fact.evidence.length) {
    return { state: "found", ...distinct[0]! };
  }
  return { state: "unreadable", source };
}

export function liveReplyFacts(packageCode: PackageCode, messageId: string, facts: Map<string, RegisterFact>) {
  const weeks = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 156 ? value : null;
  const words = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 200 ? value.trim() : null;
  const certainty = (value: unknown) => value === "estimate" || value === "commitment" ? value : null;
  // A lead time the trade stated with a condition is at most an estimate, whatever else the reply says.
  const conditional = facts.get("lead_weeks")?.conditional === true;
  const stated = mapFact(facts.get("certainty"), messageId, certainty);
  const evidence: ReplyPackageFacts = { code: packageCode,
    leadWeeks: mapFact(facts.get("lead_weeks"), messageId, weeks), basis: mapFact(facts.get("lead_basis"), messageId, words),
    certainty: conditional && stated.state === "found" && stated.value === "commitment" ? { ...stated, value: "estimate" } : stated,
    exclusions: mapFact(facts.get("exclusions"), messageId, words) };
  const qualifications = Object.fromEntries([["lead_weeks", "leadWeeks"], ["lead_basis", "basis"], ["certainty", "certainty"],
    ["exclusions", "exclusions"]].flatMap(([field, key]) => {
    const note = facts.get(field!)?.qualification;
    return note ? [[key!, note]] : [];
  }));
  return { evidence, qualifications, conditional };
}

export async function createLiveForecastBaseline(ctx: LiveContext, id: string, registerSha256: string, input: z.input<typeof baselineInput>) {
  const parsed = baselineInput.parse(input);
  const sha = digest.parse(registerSha256);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const row = await load(ctx, id, true, client);
    if (row.forecast_baseline) throw new Error("A forecast baseline already exists for this inquiry");
    const { facts, messageId } = reviewedFacts(row, sha);
    const basis = facts.get("lead_basis");
    const leadBasis = basis?.state === "provisional" && basis.evidence.length === 1 ? basis.evidence[0]!.value : undefined;
    if (typeof leadBasis !== "string") throw new Error("Reviewed register has no single lead-time basis to copy");
    const { packageCode, reason, ...rest } = parsed;
    const baseline: ProcurementBaseline = { ...rest, leadTimeBasis: leadBasis };
    deriveProcurementForecast({ baseline, current: liveReplyFacts(packageCode, messageId, new Map()).evidence });
    const stored: StoredBaseline = { packageCode, baseline, reason, createdBy: ctx.actor.userId, createdAt: new Date().toISOString(),
      sourceRegisterSha256: sha };
    await client.query("update gc_gmail_test_inquiries set forecast_baseline = $2, forecast_baseline_sha256 = $3 where id = $1",
      [row.id, stored, canonicalHash(stored)]);
    await client.query("commit");
    return { baseline: stored, sha256: canonicalHash(stored) };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function acceptLiveForecastRevision(ctx: LiveContext, id: string, input: {
  registerSha256: string; priorRevisionId: string | null; reason: string;
}) {
  const sha = digest.parse(input.registerSha256);
  const reason = text.parse(input.reason);
  const prior = input.priorRevisionId === null ? null : z.uuid().parse(input.priorRevisionId);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const row = await load(ctx, id, true, client);
    if (!row.forecast_baseline) throw new Error("No forecast baseline exists for this inquiry");
    const { version, revisions } = currentVersionRevisions(row);
    const tip = revisions.at(-1) ?? null;
    if ((tip?.id ?? null) !== prior) throw new Error("Forecast revision is stale");
    if (revisions.some((item) => item.registerSha256 === sha)) throw new Error("Evidence was already accepted");
    const { facts, messageId } = reviewedFacts(row, sha);
    const { evidence, qualifications, conditional } = liveReplyFacts(row.forecast_baseline.packageCode, messageId, facts);
    const result = deriveProcurementForecast({ baseline: row.forecast_baseline.baseline, current: evidence, previous: tip?.evidence });
    const revision: Revision = { id: randomUUID(), priorRevisionId: prior, registerSha256: sha, replyMessageId: messageId, evidence,
      qualifications, ...(conditional ? { conditionalLead: true } : {}), result, reason, baselineVersion: version, acceptedBy: ctx.actor.userId,
      acceptedAt: new Date().toISOString() };
    await client.query("update gc_gmail_test_inquiries set forecast_revisions = forecast_revisions || $2::jsonb where id = $1",
      [row.id, JSON.stringify([revision])]);
    await client.query("commit");
    return revision;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function liveAdmin(ctx: LiveContext) {
  if (ctx.actor.role !== "admin" || ctx.actor.orgId !== ctx.binding.orgId || ctx.actor.userId !== ctx.operator.userId) {
    throw new Error("Live follow-up requires the authorized administrator");
  }
}

async function lockedLease(db: { query: LiveContext["db"]["query"] }) {
  const { rowCount } = await db.query(
    `with lease as materialized (select healthy_at from gc_gmail_retention_health for share nowait),
     checked as materialized (select healthy_at, clock_timestamp() as at, least(
       (select min(expires_at) from gc_gmail_pilot_items),
       (select min(expires_at) from gc_gmail_admission_markers),
       (select min(expires_at) from gc_gmail_test_inquiries)) as earliest from lease)
     select 1 from checked where healthy_at > at - interval '90 seconds' and earliest > at`);
  if (rowCount !== 1) throw new Error("Gmail retention lease is unavailable");
}

type FollowupReview = {
  id: string; inquiry_id: string; forecast_revision_id: string; reply_id: string;
  reviewed_register: { messageId: string; proposal: { facts: RegisterFact[] } }; reviewed_sha256: string;
};

async function followupReview(ctx: ReadScope, id: string, db: { query: LiveContext["db"]["query"] } = ctx.db) {
  const { rows } = await db.query<FollowupReview>(
    `select f.id, f.inquiry_id, f.forecast_revision_id, r.id as reply_id, v.reviewed_register, v.reviewed_sha256
       from gc_gmail_test_followups f join gc_gmail_followup_replies r on r.followup_id = f.id
       join gc_gmail_followup_reviews v on v.reply_id = r.id
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and f.status = 'provider_accepted'
        and f.provider_thread_id = i.provider_thread_id and i.expires_at > clock_timestamp() + interval '10 minutes'`,
    [z.uuid().parse(id), ctx.binding.orgId, ctx.binding.bindingId]);
  const review = rows[0];
  if (!review || canonicalHash(review.reviewed_register) !== review.reviewed_sha256) {
    throw new Error("Follow-up has no exact reviewed reply");
  }
  return review;
}

export async function acceptLiveFollowupForecast(ctx: LiveContext, followupId: string, input: {
  reviewedSha256: string; priorRevisionId: string; reason: string;
}) {
  liveAdmin(ctx);
  const sha = digest.parse(input.reviewedSha256);
  const prior = z.uuid().parse(input.priorRevisionId);
  const reason = text.parse(input.reason);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const review = await followupReview(ctx, followupId, client);
    const row = await load(ctx, review.inquiry_id, true, client);
    await lockedLease(client);
    const { version, revisions } = currentVersionRevisions(row);
    const tip = revisions.at(-1);
    if (!row.forecast_baseline || !tip || tip.id !== prior || review.forecast_revision_id !== prior) {
      throw new Error("Follow-up forecast revision is stale");
    }
    if (review.reviewed_sha256 !== sha || revisions.some((item) => item.registerSha256 === sha)) {
      throw new Error("Follow-up evidence is not newly reviewed with that exact digest");
    }
    const facts = new Map(review.reviewed_register.proposal.facts.map((fact) => [fact.field, fact]));
    const { evidence, qualifications, conditional } = liveReplyFacts(row.forecast_baseline.packageCode, review.reviewed_register.messageId, facts);
    const result = deriveProcurementForecast({ baseline: row.forecast_baseline.baseline, current: evidence, previous: tip.evidence });
    const revision: Revision = { id: randomUUID(), priorRevisionId: prior, registerSha256: sha,
      replyMessageId: review.reviewed_register.messageId, evidence, qualifications, ...(conditional ? { conditionalLead: true } : {}), result, reason,
      baselineVersion: version,
      supplierAssertions: review.reviewed_register.proposal.facts.filter((fact) =>
        ["supplier_schedule_assertion", "supplier_capacity_assertion"].includes(fact.field) &&
        fact.state !== "unknown" && fact.evidence.length > 0),
      acceptedBy: ctx.actor.userId, acceptedAt: new Date().toISOString() };
    await client.query("update gc_gmail_test_inquiries set forecast_revisions = forecast_revisions || $2::jsonb where id = $1",
      [row.id, JSON.stringify([revision])]);
    await client.query("commit");
    return revision;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function followupAssessment(row: Row, review: FollowupReview) {
  const baseline = row.forecast_baseline;
  const current = currentVersionRevisions(row).revisions.at(-1);
  const previous = row.forecast_revisions.find((item) => item.id === review.forecast_revision_id);
  if (!baseline || !current || !previous || current.priorRevisionId !== previous.id || current.registerSha256 !== review.reviewed_sha256) {
    throw new Error("Follow-up has no current forecast revision for the reviewed reply");
  }
  const dependency = baseline.baseline.dependency;
  const scenario: OptionAssessmentInput["scenario"] = {
    unit: "project_week", origin: baseline.baseline.timeBasis.origin,
    startWeek: baseline.baseline.startWeek.value, requiredWeek: baseline.baseline.requiredWeek.value,
    leadTimeBasis: baseline.baseline.leadTimeBasis,
    dependency: dependency.kind === "unknown" ? { kind: "unknown", reason: dependency.rationale } : dependency,
    rationale: baseline.reason,
  };
  const option = (revision: Revision, name: string): OptionAssessmentInput["options"][number] => {
    const { leadWeeks, basis, certainty } = revision.evidence;
    const known = leadWeeks.state === "found" && basis.state === "found" && certainty.state === "found";
    const unknown = { state: "unknown" as const, reason: "Not established by reviewed evidence" };
    return { id: revision.id, name, compliance: unknown, capacity: unknown, specification: unknown, approval: unknown, cost: unknown,
      lead: known ? { state: "known", value: { weeks: leadWeeks.value, basis: basis.value, classification: certainty.value },
        source: leadWeeks.source, basisSource: basis.source } : { state: "unknown", reason: "Lead, basis or certainty is unknown or conflicting" },
      forecast: revision.result.forecast ? { week: revision.result.forecast.week, status: "conditional",
        scope: "package_dependency_only", ruleVersion: "package-week-v1" } : null };
  };
  const assessed = assessProcurementOptions({ scenario, referenceOptionId: previous.id,
    options: [option(previous, "Earlier supplier response"), option(current, "Follow-up supplier response")] });
  const byId = new Map([[previous.id, previous], [current.id, current]]);
  const assessment = { ...assessed, objective: { status: "open" as const,
    reason: "Supplier assertions are not verified capacity, a commitment or a revised numeric forecast" },
  assessments: assessed.assessments.map((item) => {
    const evidence = byId.get(item.id)!.evidence;
    return { ...item, reviewedEvidence: { leadWeeks: evidence.leadWeeks, basis: evidence.basis, certainty: evidence.certainty },
      supplierAssertions: byId.get(item.id)!.supplierAssertions ?? [] };
  }) };
  return { assessment, sha256: canonicalHash(assessment), forecastRevisionId: current.id };
}

/**
 * The exact assessment digest a closure must attest, computed from stored rows only. The workspace
 * adapter uses it to decide whether the close step is available and to show what would be attested.
 */
export async function liveFollowupCloseTarget(db: ReadScope["db"], binding: { orgId: string; bindingId: string }, followupId: string) {
  const scope: ReadScope = { db, binding: binding as ReadScope["binding"] };
  const review = await followupReview(scope, followupId);
  const row = await load(scope, review.inquiry_id, false);
  const { assessment, sha256, forecastRevisionId } = followupAssessment(row, review);
  const latest = assessment.assessments.find((item) => item.id === forecastRevisionId);
  const resolvable = !!latest && latest.viability === "conditionally_viable" && !!latest.forecast
    && latest.gaps.length === 0 && latest.blocks.length === 0;
  return { assessmentSha256: sha256, forecastRevisionId, resolvable };
}

export async function showLiveFollowupAssessment(ctx: LiveContext, followupId: string) {
  liveAdmin(ctx);
  const review = await followupReview(ctx, followupId);
  const row = await load(ctx, review.inquiry_id, false);
  const assessment = followupAssessment(row, review);
  const { rows } = await ctx.db.query<{ assessment: unknown; assessment_sha256: string; resolution: string; note: string; closed_by: string; closed_at: Date }>(
    "select assessment, assessment_sha256, resolution, note, closed_by, closed_at from gc_gmail_followup_closures where followup_id = $1",
    [review.id]);
  return { ...assessment, closure: rows[0] ?? null };
}

export async function closeLiveFollowup(ctx: LiveContext, followupId: string, input: {
  forecastRevisionId: string; assessmentSha256: string; resolution: "resolved" | "unresolved"; note: string;
}) {
  liveAdmin(ctx);
  const revisionId = z.uuid().parse(input.forecastRevisionId);
  const sha = digest.parse(input.assessmentSha256);
  const resolution = z.enum(["resolved", "unresolved"]).parse(input.resolution);
  const note = text.parse(input.note);
  await requireGmailRetentionHealthy(ctx.db);
  const client = await ctx.db.connect();
  try {
    await client.query("begin");
    const review = await followupReview(ctx, followupId, client);
    const row = await load(ctx, review.inquiry_id, true, client);
    await lockedLease(client);
    const current = followupAssessment(row, review);
    if (current.sha256 !== sha || current.forecastRevisionId !== revisionId) throw new Error("Follow-up assessment is stale");
    const latest = current.assessment.assessments.find((item) => item.id === revisionId);
    if (resolution === "resolved" && (!latest || latest.viability !== "conditionally_viable" || !latest.forecast ||
        latest.gaps.length || latest.blocks.length)) {
      throw new Error("Follow-up cannot be resolved without reviewed, cited decision evidence and a forecast");
    }
    const { rowCount } = await client.query(
      `insert into gc_gmail_followup_closures (followup_id,reply_id,forecast_revision_id,assessment,assessment_sha256,resolution,note,closed_by)
       select $1,$2,$3,$4,$5,$6,$7,$8
       where exists (select 1 from gc_gmail_retention_health h where h.healthy_at > clock_timestamp() - interval '90 seconds')
       on conflict (followup_id) do nothing`,
      [review.id, review.reply_id, revisionId, current.assessment, sha, resolution, note, ctx.actor.userId]);
    if (rowCount !== 1) throw new Error("Follow-up closure was not recorded");
    await client.query("commit");
    return { forecastRevisionId: revisionId, assessmentSha256: sha, resolution, note, closedBy: ctx.actor.userId };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function showLiveForecast(ctx: LiveContext, id: string) {
  const row = await load(ctx, id, false);
  return { inquiryId: row.id, baseline: row.forecast_baseline, baselineSha256: row.forecast_baseline_sha256,
    revisions: row.forecast_revisions, expiresAt: row.expires_at };
}

const columns = ["project_id", "inquiry_id", "package_code", "time_unit", "time_origin", "baseline_start_week", "baseline_required_week",
  "baseline_original_lead_weeks", "dependency", "baseline_week", "revision_id", "prior_revision_id", "register_sha256",
  "reply_message_id", "source_artifact_id", "source_provider_source_id", "source_location", "forecast_week", "forecast_status",
  "certainty", "exposure", "weeks_beyond_need", "change_from_previous_weeks", "unknowns", "qualifications", "rule_version", "scope",
  "accepted_at", "expires_at"];

const cell = (value: unknown) => {
  let out = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(out)) out = `'${out}`;
  return /[",\n\r]/.test(out) ? `"${out.replaceAll('"', '""')}"` : out;
};

export async function exportLiveForecastCsv(ctx: LiveContext, id: string) {
  const row = await load(ctx, id, false);
  const base = row.forecast_baseline;
  if (!base) throw new Error("No forecast baseline exists for this inquiry");
  const rev = currentVersionRevisions(row).revisions.at(-1);
  const lead = rev?.evidence.leadWeeks;
  const source = lead && lead.state !== "conflicting" ? lead.source : null;
  const result = rev?.result;
  const line = [row.project_id, row.id, base.packageCode, base.baseline.timeBasis.unit, base.baseline.timeBasis.origin,
    base.baseline.startWeek.value, base.baseline.requiredWeek.value, base.baseline.originalLeadWeeks.value, base.baseline.dependency.kind,
    result?.baselineWeek, rev?.id, rev?.priorRevisionId, rev?.registerSha256, rev?.replyMessageId, source?.artifactId,
    source?.providerSourceId, source?.location, result?.forecast?.week,
    result?.forecast ? result.forecast.status : rev ? "unknown" : "no_evidence", result?.forecast?.classification,
    result?.forecast?.exposure, result?.forecast?.weeksBeyondNeed, result?.changeFromPreviousWeeks,
    (result?.unknowns ?? []).join("; "), rev ? JSON.stringify(rev.qualifications) : "", result?.ruleVersion, result?.scope,
    rev?.acceptedAt, row.expires_at.toISOString()].map(cell).join(",");
  return `${columns.join(",")}\r\n${line}\r\n`;
}

export async function exportLiveFollowupRegisterCsv(ctx: LiveContext, followupId: string) {
  liveAdmin(ctx);
  const review = await followupReview(ctx, followupId);
  const row = await load(ctx, review.inquiry_id, false);
  const assessment = followupAssessment(row, review);
  const { rows } = await ctx.db.query<{ assessment_sha256: string; resolution: string; note: string; closed_by: string; closed_at: Date }>(
    "select assessment_sha256, resolution, note, closed_by, closed_at from gc_gmail_followup_closures where followup_id = $1", [review.id]);
  const closure = rows[0];
  const current = currentVersionRevisions(row).revisions.at(-1)!;
  const headers = ["project_id", "inquiry_id", "followup_id", "reply_message_id", "reviewed_sha256", "forecast_revision_id",
    "prior_revision_id", "reply_evidence", "qualifications", "forecast", "assessment", "assessment_sha256",
    "closure_assessment_sha256", "closure_resolution", "closure_note",
    "closed_by", "closed_at", "expires_at"];
  const values = [row.project_id, row.id, review.id, review.reviewed_register.messageId, review.reviewed_sha256, current.id,
    current.priorRevisionId, JSON.stringify(current.evidence), JSON.stringify(current.qualifications), JSON.stringify(current.result),
    JSON.stringify(assessment.assessment), assessment.sha256, closure?.assessment_sha256, closure?.resolution, closure?.note,
    closure?.closed_by, closure?.closed_at?.toISOString(),
    row.expires_at.toISOString()];
  return `${headers.join(",")}\r\n${values.map(cell).join(",")}\r\n`;
}
