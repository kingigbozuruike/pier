import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { canonicalHash } from "../sourcing/canonical";
import type { LiveContext } from "./gmail-live-test";
import { deriveProcurementForecast, type ProcurementBaseline } from "./procurement-forecast";
import type { PackageCode, SourcePointer } from "./proposal";
import type { ReplyFact, ReplyPackageFacts } from "./reply-facts";

const text = z.string().trim().min(1).max(1000);
const week = z.number().int().min(0).max(10000);
const assumption = z.strictObject({ kind: z.literal("assumption"), value: week, rationale: text });
const baselineInput = z.strictObject({
  packageCode: z.enum(["steel", "metal_deck"]),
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
  field: string; state: string; qualification?: string;
  evidence: { value?: string | number; quote: string; source: Omit<SourcePointer, "location"> & { location: string } }[];
};
interface Row {
  id: string; project_id: string; expires_at: Date; status: string;
  register: { messageId: string; proposal: { facts: RegisterFact[] } } | null;
  register_sha256: string | null; register_reviewed_by: string | null;
  forecast_baseline: StoredBaseline | null; forecast_baseline_sha256: string | null; forecast_revisions: Revision[];
}
interface StoredBaseline { packageCode: PackageCode; baseline: ProcurementBaseline; reason: string; createdBy: string; createdAt: string; sourceRegisterSha256: string }
interface Revision {
  id: string; priorRevisionId: string | null; registerSha256: string; replyMessageId: string; evidence: ReplyPackageFacts;
  qualifications: Record<string, string>; result: ReturnType<typeof deriveProcurementForecast>; reason: string;
  acceptedBy: string; acceptedAt: string;
}

async function load(ctx: LiveContext, id: string, lock: boolean, db: { query: LiveContext["db"]["query"] } = ctx.db) {
  const { rows } = await db.query<Row>(
    `select id, project_id, expires_at, status, register, register_sha256, register_reviewed_by, forecast_baseline,
            forecast_baseline_sha256, forecast_revisions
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
  const evidence: ReplyPackageFacts = { code: packageCode,
    leadWeeks: mapFact(facts.get("lead_weeks"), messageId, weeks), basis: mapFact(facts.get("lead_basis"), messageId, words),
    certainty: mapFact(facts.get("certainty"), messageId, certainty), exclusions: mapFact(facts.get("exclusions"), messageId, words) };
  const qualifications = Object.fromEntries([["lead_weeks", "leadWeeks"], ["lead_basis", "basis"], ["certainty", "certainty"],
    ["exclusions", "exclusions"]].flatMap(([field, key]) => {
    const note = facts.get(field!)?.qualification;
    return note ? [[key!, note]] : [];
  }));
  return { evidence, qualifications };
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
    const tip = row.forecast_revisions.at(-1) ?? null;
    if ((tip?.id ?? null) !== prior) throw new Error("Forecast revision is stale");
    if (row.forecast_revisions.some((item) => item.registerSha256 === sha)) throw new Error("Evidence was already accepted");
    const { facts, messageId } = reviewedFacts(row, sha);
    const { evidence, qualifications } = liveReplyFacts(row.forecast_baseline.packageCode, messageId, facts);
    const result = deriveProcurementForecast({ baseline: row.forecast_baseline.baseline, current: evidence, previous: tip?.evidence });
    const revision: Revision = { id: randomUUID(), priorRevisionId: prior, registerSha256: sha, replyMessageId: messageId, evidence,
      qualifications, result, reason, acceptedBy: ctx.actor.userId, acceptedAt: new Date().toISOString() };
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
  if (/^[=+@\t\r]/.test(out)) out = `'${out}`;
  return /[",\n\r]/.test(out) ? `"${out.replaceAll('"', '""')}"` : out;
};

export async function exportLiveForecastCsv(ctx: LiveContext, id: string) {
  const row = await load(ctx, id, false);
  const base = row.forecast_baseline;
  if (!base) throw new Error("No forecast baseline exists for this inquiry");
  const rev = row.forecast_revisions.at(-1);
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
