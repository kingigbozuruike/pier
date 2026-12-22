import { csvCell } from "../gc-intake/register-export";
import { releaseReadinessLine } from "../gc-intake/release-readiness";
import type { GcPackageView, GcWorkspace } from "../gc-intake/workspace-read-model";

/**
 * The register as a person keeps it: one row per package, in the words the screen uses, with the week the
 * plan puts it on site and the exposure against the need. Ids, digests, rule versions and the transport are
 * a separate technical record; nobody opening this in a spreadsheet is asked to read them.
 */
const columns = ["Package", "Status", "Need-by week", "Lead time (weeks)", "Forecast week",
  "Against the need", "Reply asked by", "Reply received", "Next action", "Owner", "Decision",
  "Release readiness"] as const;

const statusText = {
  exposed: "Late", unknown: "Unknown", conditional: "Conditional", on_time: "On time",
  not_interpreted: "Not read", expired: "Expired",
} as const;

const againstTheNeed = (pkg: GcPackageView) => {
  const forecast = pkg.current?.result.forecast;
  if (!forecast) return pkg.status === "not_interpreted" ? "Not read" : "Unknown";
  if (forecast.weeksBeyondNeed === 0) return "On or before the week needed";
  return `${forecast.weeksBeyondNeed} ${forecast.weeksBeyondNeed === 1 ? "week" : "weeks"} past the week needed`;
};

/**
 * The decision column says what the record holds, in the same terms as the readiness line beside it, so a
 * stale approval does not read as one that is ready to act on.
 */
const decisionText = (pkg: GcPackageView) =>
  !pkg.decision ? "None recorded"
    : pkg.decision.status === "approved" ? "Approved"
      : pkg.decision.status === "stale" ? "Approval no longer covers the current evidence"
        : "Draft recorded, waiting on a person";

const day = (value: string | Date | null | undefined) =>
  value ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(value)) : "";

function row(pkg: GcPackageView, labels: Map<string, string>) {
  return [
    labels.get(pkg.code ?? "") ?? pkg.name,
    statusText[pkg.status],
    pkg.needByWeek ?? "",
    pkg.baseline?.baseline.originalLeadWeeks.value ?? "",
    pkg.current?.result.forecast?.week ?? "",
    againstTheNeed(pkg),
    day(pkg.clock.returnBy),
    day(pkg.clock.replyReceivedAt),
    pkg.nextAction,
    pkg.decision?.payload.ownerName ?? "",
    decisionText(pkg),
    releaseReadinessLine(pkg.readiness),
  ].map(csvCell).join(",");
}

/**
 * The register the pilot screen offers, as a download: the same rows, in plain headings, and each package
 * named the way the screen names it. The labels come from the pilot's own read, because the operator's
 * workspace still calls a package by its code.
 */
export function exportPilotRegisterCsv(workspace: GcWorkspace, labels: Map<string, string> = new Map()) {
  return [columns.join(","), ...workspace.packages.map((pkg) => row(pkg, labels))].join("\r\n") + "\r\n";
}
