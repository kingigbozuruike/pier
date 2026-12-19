import { requireProject } from "../access";
import type { Actor } from "../actor";
import { getPool } from "../db/pool";
import type { ReplyPackageFacts } from "./reply-facts";

const columns = ["project_id", "project_name", "package_code", "baseline_id", "inquiry_id", "time_unit", "time_origin",
  "baseline_start_week", "baseline_required_week", "baseline_original_lead_weeks", "dependency", "baseline_week",
  "revision_id", "prior_revision_id", "reply_id", "reply_sha256", "source_artifact_id", "source_provider_source_id",
  "source_location", "forecast_week", "forecast_status", "certainty", "exposure", "weeks_beyond_need",
  "change_from_previous_weeks", "unknowns", "rule_version", "scope", "accepted_at"] as const;

export function csvCell(value: unknown) {
  // A finite number is data, not text: a negative variance is exported as -72, never as a guarded '-72.
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  let text = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function exportForecastRegisterCsv(actor: Actor, projectId: string) {
  const db = getPool();
  const project = await requireProject(db, actor, projectId);
  const { rows } = await db.query(
    `select b.id as baseline_id, b.inquiry_id, b.package_code, b.baseline,
            r.id as revision_id, r.prior_revision_id, r.reply_id, r.reply_sha256, r.evidence, r.result, r.accepted_at
       from gc_forecast_baselines b
       left join gc_forecast_revisions r on r.org_id=b.org_id and r.baseline_id=b.id
        and not exists (select 1 from gc_forecast_revisions n where n.org_id=r.org_id and n.baseline_id=r.baseline_id and n.prior_revision_id=r.id)
      where b.org_id=$1 and b.project_id=$2 order by b.package_code, b.id`,
    [actor.orgId, projectId]);
  const lines = [columns.join(",")];
  for (const row of rows) {
    const evidence = row.evidence as ReplyPackageFacts | null;
    const lead = evidence?.leadWeeks;
    const source = lead && lead.state !== "conflicting" ? lead.source : null;
    const result = row.result;
    lines.push([project.id, project.name, row.package_code, row.baseline_id, row.inquiry_id, row.baseline.timeBasis.unit,
      row.baseline.timeBasis.origin, row.baseline.startWeek.value, row.baseline.requiredWeek.value,
      row.baseline.originalLeadWeeks.value, row.baseline.dependency.kind, result?.baselineWeek ?? "",
      row.revision_id, row.prior_revision_id, row.reply_id, row.reply_sha256, source?.artifactId, source?.providerSourceId,
      source?.location, result?.forecast?.week, result?.forecast ? result.forecast.status : row.revision_id ? "unknown" : "no_evidence",
      result?.forecast?.classification, result?.forecast?.exposure, result?.forecast?.weeksBeyondNeed,
      result?.changeFromPreviousWeeks, (result?.unknowns ?? []).join("; "), result?.ruleVersion, result?.scope,
      row.accepted_at].map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
