import { csvCell } from "./register-export";
import { releaseReadinessLine } from "./release-readiness";
import type { GcPackageView, GcWorkspace } from "./workspace-read-model";

const columns = ["package_id", "package_name", "package_code", "code_verified", "source_label", "status", "baseline_lead_weeks",
  "assumed_baseline_week", "need_by_week", "prior_forecast_week", "current_forecast_week", "variance_to_need_weeks",
  "variance", "basis_certainty", "source_count", "return_by", "reply_clock", "days_before_return_by",
  "reply_received_at", "next_action", "owner", "decision_status", "approval_digest",
  "transport", "followup_status", "closure", "forecast_revision_id", "reply_id", "rule_version", "scope",
  "release_readiness", "readiness_release_basis", "readiness_bid", "readiness_approval", "readiness_release_milestone",
  "readiness_forecast_vs_need", "latest_release_week", "baseline_version"] as const;

const statusText = {
  exposed: "Exposed", unknown: "Unknown", conditional: "Conditional", on_time: "On time",
  not_interpreted: "Not interpreted", expired: "Expired",
} as const;

function sourceCount(pkg: GcPackageView) {
  return pkg.current ? pkg.current.sources.filter((source) => source.role === "attachment").length : 0;
}

function varianceText(pkg: GcPackageView) {
  const forecast = pkg.current?.result.forecast;
  if (!forecast) return pkg.status === "not_interpreted" ? "Not interpreted" : "Unknown";
  if (forecast.weeksBeyondNeed === 0) return "On or before need";
  return `${forecast.weeksBeyondNeed} weeks past need`;
}

const gateStatus = (pkg: GcPackageView, gate: string) =>
  pkg.readiness?.gates.find((item) => item.gate === gate)?.status ?? "";

function row(pkg: GcPackageView, transport: string) {
  const forecast = pkg.current?.result.forecast ?? null;
  const certainty = pkg.current?.evidence.certainty;
  return [
    pkg.id, pkg.name, pkg.codeVerified ? pkg.code ?? "" : "", pkg.codeVerified, pkg.sourceLabel, statusText[pkg.status],
    pkg.baseline?.baseline.originalLeadWeeks.value ?? "", pkg.current?.result.baselineWeek ?? "",
    pkg.needByWeek ?? "", pkg.prior?.result.forecast?.week ?? "", forecast?.week ?? "",
    forecast ? forecast.weeksBeyondNeed : "", varianceText(pkg),
    certainty?.state === "found" ? `Supplier claims ${certainty.value}` : "", sourceCount(pkg),
    pkg.clock.returnBy ?? "", pkg.clock.text, pkg.clock.daysBeforeReturnBy ?? "",
    pkg.clock.replyReceivedAt ?? "",
    pkg.nextAction, pkg.decision?.payload.ownerName ?? "", pkg.decision?.status ?? "",
    pkg.decision?.payloadSha256 ?? "", pkg.decision ? transport : "", pkg.followup?.state ?? "",
    pkg.followup?.closure?.resolution ?? "", pkg.current?.id ?? "", pkg.current?.replyId ?? "",
    pkg.current?.result.ruleVersion ?? "", pkg.current?.result.scope ?? "",
    releaseReadinessLine(pkg.readiness), gateStatus(pkg, "release_basis"), gateStatus(pkg, "bid_status"),
    gateStatus(pkg, "approval"), gateStatus(pkg, "release_milestone"), gateStatus(pkg, "forecast_vs_need"),
    pkg.readiness?.latestReleaseWeek ?? "", pkg.baseline?.version ?? (pkg.baseline ? 1 : ""),
  ].map(csvCell).join(",");
}

/**
 * The register CSV is produced from the same read model the workspace screen renders,
 * so an uninterpreted package and an unknown forecast export exactly what was shown.
 */
export function exportWorkspaceRegisterCsv(workspace: GcWorkspace) {
  return [columns.join(","), ...workspace.packages.map((pkg) => row(pkg, workspace.transport))]
    .join("\r\n") + "\r\n";
}

const auditColumns = ["project_id", "occurred_at", "event_type", "event_label", "entity_type", "entity_id",
  "actor", "digest", "metadata"] as const;

/**
 * The audit history as it is shown, newest first: one row per recorded event with the actor, the
 * digest the event pinned and its metadata. Live pilot rows carry the events the read model
 * derives from their own stored instants and digests, so an export never invents an actor.
 */
export function exportWorkspaceAuditCsv(workspace: GcWorkspace) {
  const digestKeys = ["payloadSha256", "approvalSha256", "snapshotSha256", "envelopeSha256"];
  const lines = [auditColumns.join(",")];
  for (const entry of workspace.audit) {
    const digest = digestKeys.map((key) => entry.metadata[key]).find((value) => typeof value === "string") ?? "";
    lines.push([workspace.project.id, entry.occurredAt, entry.eventType, auditLabel(entry.eventType), entry.entityType,
      entry.entityId, entry.actorName, digest, JSON.stringify(entry.metadata)].map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

const auditLabels: Record<string, string> = {
  "gc_intake.recorded": "Intake recorded",
  "gc_inquiry.drafted": "Inquiry drafted",
  "gc_inquiry.approved": "Inquiry approved",
  "gc_inquiry.provider_accepted": "Inquiry send recorded",
  "gc_inquiry.uncertain": "Inquiry delivery unknown",
  "gc_trade_reply.matched": "Reply matched",
  "gc_forecast.baseline_created": "Forecast baseline recorded",
  "gc_forecast.revision_accepted": "Forecast revision accepted",
  "gc_decision.drafted": "Follow-up decision drafted",
  "gc_decision.approved": "Follow-up decision approved",
  "gc_followup.queued": "Follow-up attempt queued",
  "gc_followup.provider_accepted": "Follow-up send recorded",
  "gc_followup.invalidated": "Follow-up attempt invalidated",
  "gc_followup.uncertain": "Follow-up delivery unknown",
  "gc_followup.closed": "Follow-up closed",
};

/** A reader-facing label for a stored event type; an unknown type exports its raw name. */
function auditLabel(eventType: string) {
  return auditLabels[eventType] ?? eventType;
}
