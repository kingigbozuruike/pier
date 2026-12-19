import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { canonicalHash } from "../sourcing/canonical";
import { deriveProcurementForecast, type ProcurementBaseline } from "./procurement-forecast";
import type { PackageCode } from "./proposal";
import type { ReplyPackageFacts, ReplySnapshot } from "./reply-facts";

const text = z.string().trim().min(1).max(1000);
const week = z.number().int().min(0).max(10000);
const assumption = z.strictObject({ kind: z.literal("assumption"), value: week, rationale: text });
const baselineSchema = z.strictObject({
  timeBasis: z.strictObject({ unit: z.literal("project_week"), origin: text }),
  startWeek: assumption,
  requiredWeek: assumption,
  originalLeadWeeks: assumption,
  dependency: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("sequential"), rationale: text }),
    z.strictObject({ kind: z.literal("overlap"), weeks: week, rationale: text }),
    z.strictObject({ kind: z.literal("unknown"), rationale: text }),
  ]),
  leadTimeBasis: text,
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const packageCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const lock = (db: Db, actor: Actor) =>
  db.query("select pg_advisory_xact_lock(hashtext('gc_intake'), hashtext($1))", [actor.orgId]);

interface BaselineRow {
  id: string;
  project_id: string;
  inquiry_id: string;
  package_code: PackageCode;
  baseline: ProcurementBaseline;
}
interface RevisionRow {
  id: string;
  reply_id: string;
  evidence: ReplyPackageFacts;
}

async function inquiry(db: Db, actor: Actor, projectId: string, inquiryId: string) {
  const { rows: [row] } = await db.query<{ envelope: { scope: { code: string }[] } }>(
    `select o.envelope from gc_inquiry_outbox o
       join gc_intake_decisions d on d.org_id=o.org_id and d.intake_id=o.intake_id and d.project_id=o.project_id
       join gc_intakes i on i.org_id=o.org_id and i.id=o.intake_id and i.proposal_sha256=o.source_sha256
      where o.org_id=$1 and o.project_id=$2 and o.id=$3 and o.status='provider_accepted'
        and not exists (select 1 from gc_intakes n where n.org_id=i.org_id and n.prior_intake_id=i.id and n.revision_issue is null)`,
    [actor.orgId, projectId, inquiryId],
  );
  if (!row) throw notFound("Current inquiry");
  return row;
}

export async function createForecastBaseline(actor: Actor, projectId: string, input: {
  inquiryId: string; packageCode: PackageCode; baseline: ProcurementBaseline; reason: string;
}) {
  if (!isUuid(input.inquiryId) || !packageCode.safeParse(input.packageCode).success) throw invalid("Invalid inquiry or package");
  const parsed = baselineSchema.safeParse(input.baseline);
  const reason = text.safeParse(input.reason);
  if (!parsed.success || !reason.success) throw invalid("Expected a bounded, explicitly assumed baseline and reason");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await lock(db, actor);
    const source = await inquiry(db, actor, projectId, input.inquiryId);
    if (!source.envelope.scope.some((item) => item.code === input.packageCode)) throw notFound("Inquiry package");
    const baseline = parsed.data;
    const placeholder: ReplyPackageFacts = { code: input.packageCode,
      leadWeeks: { state: "missing", source: { artifactId: "", providerSourceId: "", location: "" } },
      basis: { state: "missing", source: { artifactId: "", providerSourceId: "", location: "" } },
      certainty: { state: "missing", source: { artifactId: "", providerSourceId: "", location: "" } },
      exclusions: { state: "missing", source: { artifactId: "", providerSourceId: "", location: "" } } };
    try { deriveProcurementForecast({ baseline, current: placeholder }); }
    catch { throw invalid("Invalid baseline or project-week horizon"); }
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_forecast_baselines (org_id, project_id, inquiry_id, package_code, baseline, reason, created_by)
       values ($1,$2,$3,$4,$5,$6,$7) on conflict (org_id, project_id, package_code) do nothing returning id`,
      [actor.orgId, projectId, input.inquiryId, input.packageCode, baseline, reason.data, actor.userId],
    );
    if (!rows[0]) throw conflict("A baseline already exists for this inquiry package");
    await recordAudit(db, actor, { eventType: "gc_forecast.baseline_created", entityType: "gc_forecast_baseline",
      entityId: rows[0].id, projectId, metadata: { inquiryId: input.inquiryId, packageCode: input.packageCode } });
    return rows[0];
  });
}

export async function appendForecastRevision(actor: Actor, projectId: string, baselineId: string, input: {
  replyId: string; snapshotSha256: string; priorRevisionId: string | null; reason: string;
}) {
  if (!isUuid(baselineId) || !isUuid(input.replyId) || (input.priorRevisionId !== null && !isUuid(input.priorRevisionId))
    || !digest.safeParse(input.snapshotSha256).success || !text.safeParse(input.reason).success) throw invalid("Invalid forecast revision");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await lock(db, actor);
    const { rows: [base] } = await db.query<BaselineRow>(
      "select * from gc_forecast_baselines where org_id=$1 and project_id=$2 and id=$3", [actor.orgId, projectId, baselineId]);
    if (!base) throw notFound("Forecast baseline");
    await inquiry(db, actor, projectId, base.inquiry_id);
    const { rows: [previous] } = await db.query<RevisionRow>(
      `select r.id, r.reply_id, r.evidence from gc_forecast_revisions r
       where r.org_id=$1 and r.baseline_id=$2 and not exists
         (select 1 from gc_forecast_revisions n where n.org_id=r.org_id and n.baseline_id=r.baseline_id and n.prior_revision_id=r.id)`,
      [actor.orgId, base.id],
    );
    if ((previous?.id ?? null) !== input.priorRevisionId) throw conflict("Forecast revision is stale");
    const { rows: [reply] } = await db.query<{ id: string; prior_reply_id: string | null; register_snapshot: ReplySnapshot }>(
      `select r.id, r.prior_reply_id, r.register_snapshot from gc_trade_replies r
       where r.org_id=$1 and r.id=$2 and r.inquiry_id=$3 and r.quarantine_reason is null
         and not exists (select 1 from gc_trade_replies n where n.org_id=r.org_id and n.prior_reply_id=r.id)`,
      [actor.orgId, input.replyId, base.inquiry_id],
    );
    if (!reply || canonicalHash(reply.register_snapshot) !== input.snapshotSha256) throw conflict("Reply snapshot is stale or unavailable");
    if (previous && reply.prior_reply_id !== previous.reply_id) throw conflict("Reply is not the next evidence revision");
    const evidence = reply.register_snapshot.packages.find((item) => item.code === base.package_code);
    if (!evidence) throw conflict("Reply does not contain this package");
    let result: ReturnType<typeof deriveProcurementForecast>;
    try { result = deriveProcurementForecast({ baseline: base.baseline, current: evidence, previous: previous?.evidence }); }
    catch { throw invalid("Evidence exceeds the project-week horizon"); }
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_forecast_revisions (org_id,baseline_id,prior_revision_id,reply_id,reply_sha256,evidence,result,reason,accepted_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing returning id`,
      [actor.orgId, base.id, previous?.id ?? null, reply.id, input.snapshotSha256, evidence, result, input.reason.trim(), actor.userId],
    );
    if (!rows[0]) throw conflict("Evidence was already accepted");
    await recordAudit(db, actor, { eventType: "gc_forecast.revision_accepted", entityType: "gc_forecast_revision",
      entityId: rows[0].id, projectId, metadata: { baselineId, replyId: reply.id, snapshotSha256: input.snapshotSha256 } });
    return { id: rows[0].id, result };
  });
}

export async function getForecastHistory(actor: Actor, projectId: string, baselineId: string) {
  const db = getPool();
  await requireProject(db, actor, projectId);
  if (!isUuid(baselineId)) throw notFound("Forecast baseline");
  const { rows: [baseline] } = await db.query(
    "select * from gc_forecast_baselines where org_id=$1 and project_id=$2 and id=$3", [actor.orgId, projectId, baselineId]);
  if (!baseline) throw notFound("Forecast baseline");
  const { rows: revisions } = await db.query(
    `with recursive chain as (
       select r.*, 0 as ordinal from gc_forecast_revisions r where r.org_id=$1 and r.baseline_id=$2 and r.prior_revision_id is null
       union all
       select r.*, c.ordinal+1 from gc_forecast_revisions r join chain c on r.org_id=c.org_id and r.baseline_id=c.baseline_id and r.prior_revision_id=c.id
     ) select * from chain order by ordinal`, [actor.orgId, baselineId]);
  return { baseline, revisions };
}
