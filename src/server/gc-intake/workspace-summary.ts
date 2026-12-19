import type { ReplyClock } from "./reply-clock";

const knownPackageNames: Record<string, string> = { steel: "Structural steel", metal_deck: "Metal deck" };

/** A package's display name from its own token, for a package the source never labelled. */
export function packageLabel(code: string) {
  const words = code.split(/[^a-z0-9]+/i).filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");
  return knownPackageNames[code] ?? (words || code);
}

export type GcPackageStatus = "exposed" | "unknown" | "conditional" | "on_time" | "not_interpreted" | "expired";

export type GcFollowupState = "not_sent" | "open_send_failed_or_uncertain" | "awaiting_reply"
  | "reply_matched_forecast_unreviewed" | "ready_to_close" | "closed";

export interface GcStatusInput {
  hasBaseline: boolean;
  forecast: { week: number; weeksBeyondNeed: number } | null;
  dependency: "sequential" | "overlap" | "unknown" | null;
  expiresAt: Date | null;
  now: Date;
}

/** Status order follows the register's fixed sort: exposure first, uninterpreted last. */
export const statusRank: Record<GcPackageStatus, number> = {
  exposed: 0, unknown: 1, conditional: 2, on_time: 3, not_interpreted: 4, expired: 5,
};

export function packageStatus(input: GcStatusInput): GcPackageStatus {
  if (input.expiresAt && input.now.getTime() > input.expiresAt.getTime()) return "expired";
  if (!input.hasBaseline) return "not_interpreted";
  if (!input.forecast || input.dependency === "unknown") return "unknown";
  if (input.dependency === "overlap") return "conditional";
  return input.forecast.weeksBeyondNeed > 0 ? "exposed" : "on_time";
}

export function sortPackages<T extends { status: GcPackageStatus; needByWeek: number | null; name: string }>(packages: T[]): T[] {
  return [...packages].sort((a, b) => statusRank[a.status] - statusRank[b.status]
    || (a.needByWeek ?? Number.MAX_SAFE_INTEGER) - (b.needByWeek ?? Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name));
}

const countLabels: Record<GcPackageStatus, string> = {
  exposed: "exposed", unknown: "unknown", conditional: "conditional", on_time: "on time",
  not_interpreted: "not yet interpreted", expired: "expired",
};

export function packageCountLine(packages: { status: GcPackageStatus }[]): string {
  const total = packages.length;
  if (!total) return "No packages in the register";
  const counts = new Map<GcPackageStatus, number>();
  for (const pkg of packages) counts.set(pkg.status, (counts.get(pkg.status) ?? 0) + 1);
  const parts = [...counts].sort((a, b) => statusRank[a[0]] - statusRank[b[0]])
    .map(([status, count]) => `${count} ${countLabels[status]}`);
  return `${total} ${total === 1 ? "package" : "packages"}: ${parts.join(", ")}`;
}

export function nextAction(input: {
  status: GcPackageStatus;
  decision: "draft" | "approved" | "stale" | null;
  followup: GcFollowupState | null;
  weeksBeyondNeed?: number | null;
  closureResolution?: "resolved" | "unresolved" | null;
  /** The request's reply clock, so open work always states how overdue it is. */
  clock?: ReplyClock | null;
}): string {
  const { status, decision, followup } = input;
  const clock = input.clock && input.clock.state !== "not_requested" ? input.clock : null;
  if (status === "expired") return "Source evidence expired";
  if (status === "not_interpreted") return "View source";
  if (followup === "closed") {
    if (input.closureResolution === "unresolved") {
      return `Closed unresolved; objective still open${clock ? ` — ${clock.text}` : ""}`;
    }
    if (input.weeksBeyondNeed && input.weeksBeyondNeed > 0) return `Objective resolved; still ${input.weeksBeyondNeed} weeks past need`;
    return status === "on_time" ? "Objective resolved; on or before need" : "Objective resolved";
  }
  if (followup === "ready_to_close") return "Close with the matched evidence";
  if (followup === "awaiting_reply") {
    if (!clock) return "Await the counterpart reply";
    return clock.state === "overdue" ? `Chase the counterpart reply — ${clock.text}` : `Await the counterpart reply — ${clock.text}`;
  }
  // An overdue request must show its clock on any line, including the states that never mention a reply.
  const withOverdue = (action: string) =>
    clock?.state === "overdue" && !action.includes(clock.text) ? `${action} — ${clock.text}` : action;
  if (followup === "open_send_failed_or_uncertain") return withOverdue("Resolve the delivery outcome");
  if (followup === "reply_matched_forecast_unreviewed") return "Accept the reply into the forecast";
  if (decision === "draft") return withOverdue("Approve or revise the decision");
  if (decision === "stale") return withOverdue("Re-draft the decision against current evidence");
  if (decision === "approved" && followup === "not_sent") return withOverdue("Dispatch the approved follow-up");
  if (decision === "approved") return withOverdue("Queue the approved follow-up");
  return withOverdue(status === "unknown" ? "Provide the missing dependency fact" : "Record a follow-up decision");
}

export function needsAttention(input: {
  status: GcPackageStatus;
  decision: "draft" | "approved" | "stale" | null;
  followup: GcFollowupState | null;
  clock?: ReplyClock | null;
}): boolean {
  if (input.status === "exposed" || input.status === "unknown" || input.status === "expired") return true;
  if (input.decision === "draft" || input.decision === "stale") return true;
  if (input.clock?.state === "overdue") return true;
  return input.followup === "ready_to_close" || input.followup === "reply_matched_forecast_unreviewed"
    || input.followup === "open_send_failed_or_uncertain";
}
