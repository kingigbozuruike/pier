import { csvCell } from "./register-export";
import type { GcPackageView, GcWorkspace } from "./workspace-read-model";

const columns = ["package_id", "package_name", "package_code", "code_verified", "source_label", "status", "baseline_lead_weeks",
  "assumed_baseline_week", "need_by_week", "prior_forecast_week", "current_forecast_week", "variance_to_need_weeks",
  "variance", "basis_certainty", "source_count", "return_by", "reply_clock", "days_before_return_by",
  "reply_received_at", "next_action", "owner", "decision_status", "approval_digest",
  "transport", "followup_status", "closure", "forecast_revision_id", "reply_id", "rule_version", "scope"] as const;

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
    pkg.followup?.replyReceivedAt ?? pkg.current?.reply.receivedAt ?? "",
    pkg.nextAction, pkg.decision?.payload.ownerName ?? "", pkg.decision?.status ?? "",
    pkg.decision?.payloadSha256 ?? "", pkg.decision ? transport : "", pkg.followup?.state ?? "",
    pkg.followup?.closure?.resolution ?? "", pkg.current?.id ?? "", pkg.current?.replyId ?? "",
    pkg.current?.result.ruleVersion ?? "", pkg.current?.result.scope ?? "",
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
