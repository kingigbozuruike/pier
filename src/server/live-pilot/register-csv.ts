import { csvCell } from "../gc-intake/register-export";
import { releaseReadinessLine } from "../gc-intake/release-readiness";
import type { GcPackageView, GcWorkspace } from "../gc-intake/workspace-read-model";
import type { PilotScheduleLine } from "./register";
import type { GcPackageStatus } from "../gc-intake/workspace-summary";
import type { ReplyClock } from "../gc-intake/reply-clock";

/**
 * The register as a person keeps it: one row per package, in the words the screen uses, with the week the
 * plan puts it on site and the exposure against the need. Ids, digests, rule versions and the transport are
 * a separate technical record; nobody opening this in a spreadsheet is asked to read them.
 */
export const pilotRegisterHeader = ["Package", "Status", "Need-by week", "Lead time (weeks)", "Forecast week",
  "Against the need", "Reply asked by", "Reply received", "Next action", "Owner", "Decision",
  "Release readiness"] as const;

export const pilotStatusText = {
  exposed: "Late", unknown: "Unknown", conditional: "Conditional", on_time: "On time",
  not_interpreted: "Not read", expired: "Expired",
} as const;

/**
 * The week column and the exposure beside it come from the pilot's own schedule when it has a line for the
 * package, so the file states the week the screen states. The workspace view is the fallback, because it is
 * also what the operator's own screens read.
 */
const scheduleCell = (pkg: GcPackageView, schedule: Map<string, PilotScheduleLine> | undefined) =>
  schedule?.get(pkg.code ?? "") ?? null;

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
export const plainDecisionText = (decision: { status: string } | null) =>
  !decision ? "None recorded"
    : decision.status === "approved" ? "Approved"
      : decision.status === "stale" ? "Approval no longer covers the current evidence"
        : "Draft recorded, waiting on a person";

/**
 * The next action in the words the download's reader uses. The operator workspace names the same step for
 * its own screen ("Close with the matched evidence"); this is the file's own wording, so the export never
 * asks a person to open a screen to understand a cell.
 */
export function plainNextAction(input: {
  status: GcPackageStatus;
  decision: "draft" | "approved" | "stale" | null;
  followup: string | null;
  clock?: ReplyClock | null;
  closure?: "resolved" | "unresolved" | null;
  weeksBeyondNeed?: number | null;
}) {
  const clock = input.clock && input.clock.state !== "not_requested" ? input.clock : null;
  const overdue = clock?.state === "overdue" ? clock.text : null;
  const withOverdue = (text: string) => overdue && !text.includes(overdue) ? `${text} — ${overdue}` : text;
  const { status, decision, followup } = input;
  if (status === "expired") return "The documents behind this package are out of date";
  if (status === "not_interpreted") return "Open the document this package came from";
  if (followup === "closed") {
    if (input.closure === "unresolved") return withOverdue("Still open: the trade has not settled it");
    if (input.weeksBeyondNeed && input.weeksBeyondNeed > 0) {
      return `Settled, and still ${input.weeksBeyondNeed} ${input.weeksBeyondNeed === 1 ? "week" : "weeks"} `
        + "past the week it is needed";
    }
    return status === "on_time" ? "Settled, on or before the week needed" : "Settled";
  }
  if (followup === "ready_to_close") return "Close it out against the reply on file";
  if (followup === "awaiting_reply") {
    return overdue ? withOverdue("Chase the trade for an answer") : "Wait for the trade's answer";
  }
  if (followup === "open_send_failed_or_uncertain") return withOverdue("Find out whether that message went");
  if (followup === "reply_matched_forecast_unreviewed") return "Bring the reply into the schedule";
  if (followup === "not_sent" && decision === "approved") return withOverdue("Send the approved question");
  if (decision === "draft") return withOverdue("Approve or change the decision");
  if (decision === "stale") return withOverdue("Write the decision again against the latest answer");
  if (decision === "approved") return withOverdue("Send the approved question");
  return withOverdue(status === "unknown" ? "Get the fact this package waits on" : "Decide what to ask next");
}

const day = (value: string | Date | null | undefined) =>
  value ? new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(value)) : "";

function row(pkg: GcPackageView, labels: Map<string, string>,
  schedule: Map<string, PilotScheduleLine> | undefined) {
  const line = scheduleCell(pkg, schedule);
  return [
    labels.get(pkg.code ?? "") ?? pkg.name,
    line?.state === "declined" ? "Declined" : pilotStatusText[pkg.status],
    pkg.needByWeek ?? "",
    // The lead the week beside it was computed from: the accepted answer, and the baseline only when
    // nothing has been accepted yet. A baseline figure printed next to a revised week cannot be reconciled.
    line?.leadWeeks ?? (pkg.current?.evidence.leadWeeks?.state === "found" ? pkg.current.evidence.leadWeeks.value
      : pkg.baseline?.baseline.originalLeadWeeks.value ?? ""),
    line ? line.week ?? "" : pkg.current?.result.forecast?.week ?? "",
    line ? line.note : againstTheNeed(pkg),
    day(pkg.clock.returnBy),
    day(pkg.clock.replyReceivedAt),
    line?.state === "declined" ? "No answer to chase: the firm declined" : plainNextAction({ status: pkg.status, decision: pkg.decision?.status ?? null,
      followup: pkg.followup?.state ?? null, clock: pkg.clock,
      closure: pkg.followup?.closure?.resolution ?? null,
      weeksBeyondNeed: pkg.current?.result.forecast?.weeksBeyondNeed ?? null }),
    pkg.decision?.payload.ownerName ?? "",
    plainDecisionText(pkg.decision),
    releaseReadinessLine(pkg.readiness),
  ].map(csvCell).join(",");
}

/**
 * The register the pilot screen offers, as a download: the same rows, in plain headings, and each package
 * named the way the screen names it. The labels come from the pilot's own read, because the operator's
 * workspace still calls a package by its code.
 */
export function exportPilotRegisterCsv(workspace: GcWorkspace, labels: Map<string, string> = new Map(),
  schedule?: Map<string, PilotScheduleLine>) {
  return [pilotRegisterHeader.join(","), ...workspace.packages.map((pkg) => row(pkg, labels, schedule))]
    .join("\r\n") + "\r\n";
}
