/**
 * The release-readiness record of one package at one moment: five gates read from facts already
 * stored, so the register, the decision card and the CSV export state the same thing.
 *
 * Pure and deterministic — it reads no clock, calls no model, writes nothing. Each gate either
 * holds, carries a named risk, is blocked by a recorded decision, or names the fact that is
 * missing. Nothing here approves, releases, awards or sends.
 */
import type { ProcurementBaseline } from "./procurement-forecast";
import type { ReplyClock } from "./reply-clock";

export type ReleaseGateId = "release_basis" | "bid_status" | "approval" | "release_milestone" | "forecast_vs_need";

/**
 * `in_hand` and `late` are separate words on purpose: a supplier statement in hand is recorded but not
 * secured, and a forecast past the need-by date is a miss rather than a risk that might still clear.
 */
export type ReleaseGateStatus = "met" | "in_hand" | "at_risk" | "late" | "blocked" | "unknown";

/** Blocked first, then a named risk, then an undecided gate, then ready. */
export type ReleaseReadinessState = "blocked" | "at_risk" | "incomplete" | "ready";

export interface ReleaseGate {
  gate: ReleaseGateId;
  label: string;
  status: ReleaseGateStatus;
  /** The deterministic sentence behind the status, naming the stored fact it came from. */
  basis: string;
  /** The fact that is not recorded, when the gate cannot be decided. */
  missing: string | null;
}

export interface ReleaseReadiness {
  state: ReleaseReadinessState;
  gates: ReleaseGate[];
  /** The last project week a release can start and still meet the need at the assumed lead. */
  latestReleaseWeek: number | null;
  /** The week the recorded plan itself projects the material in place. */
  plannedWeek: number | null;
  requiredWeek: number | null;
  ruleVersion: "release-readiness-v1";
}

/** One recorded supplier statement as an option assessment read it, when an assessment exists. */
export interface ReleaseAssessment {
  viability: "conditionally_viable" | "unknown" | "blocked";
  gaps: readonly string[];
  blocks: readonly string[];
}

export interface ReleaseReadinessInput {
  baseline: ProcurementBaseline | null;
  /** The current accepted forecast revision, or null when none is accepted. */
  revision: { forecast: { week: number; weeksBeyondNeed: number } | null; unknowns: readonly string[];
    certainty: "estimate" | "commitment" | null } | null;
  /** The approval that covers a trade request, when one is recorded. */
  decision: { status: "draft" | "approved" | "stale"; approvedAt?: Date | null; approvedByName?: string | null } | null;
  /** The follow-through this package's own request reached, so an unanswered question is in the record. */
  followup: { state: string; closureResolution: "resolved" | "unresolved" | null } | null;
  /** The request's own reply clock, so an overdue request is visible in the record. */
  clock: ReplyClock;
  /** The option assessment recorded for this package's evidence, when there is one. */
  assessment?: ReleaseAssessment | null;
}

const label: Record<ReleaseGateId, string> = {
  release_basis: "Release basis",
  bid_status: "Bid status",
  approval: "Approval",
  release_milestone: "Release milestone",
  forecast_vs_need: "Forecast against need",
};

const gate = (id: ReleaseGateId, status: ReleaseGateStatus, basis: string, missing: string | null = null): ReleaseGate =>
  ({ gate: id, label: label[id], status, basis, missing });

/**
 * Called "release basis" on purpose: Pier records the trigger a lead time runs from, not the design
 * release itself, so this gate says the basis is recorded — never that shop drawings were released.
 */
function releaseBasis(baseline: ProcurementBaseline | null): ReleaseGate {
  if (!baseline) return gate("release_basis", "unknown", "No procurement baseline is recorded.",
    "A baseline with the release trigger the lead time runs from");
  // The recorded trigger is quoted as written, so a source's own capitalisation never splices into a sentence.
  const trigger = /^from\b/i.test(baseline.leadTimeBasis.trim())
    ? `“${baseline.leadTimeBasis.trim()}”` : `from “${baseline.leadTimeBasis.trim()}”`;
  if (baseline.dependency.kind === "unknown") {
    return gate("release_basis", "unknown", `Lead time runs ${trigger}, but the package relationship is unknown.`,
      "The dependency relationship between this package and the work it waits on");
  }
  const relation = baseline.dependency.kind === "overlap"
    ? `overlapping ${baseline.dependency.weeks} week${baseline.dependency.weeks === 1 ? "" : "s"}` : "sequential";
  return gate("release_basis", "met",
    `Lead time runs ${trigger}; the ${relation} relationship is recorded with its rationale.`);
}

/** An unanswered clarification is a live risk to the bid, so it names the days it is late. */
function clarificationNote(input: ReleaseReadinessInput) {
  if (input.followup?.closureResolution === "unresolved") {
    return { status: "at_risk" as const, text: " The clarification round closed unresolved, so the question it asked stays open." };
  }
  if (input.clock.state === "overdue" && input.followup && input.followup.state !== "closed") {
    return { status: "at_risk" as const, text: ` The counterpart has not replied to the ${input.clock.request ?? "request"}: ${input.clock.text}.` };
  }
  return null;
}

function bidStatus(input: ReleaseReadinessInput): ReleaseGate {
  const { revision, assessment } = input;
  const clarification = clarificationNote(input);
  if (assessment?.viability === "blocked") {
    return gate("bid_status", "blocked", `The recorded statement blocks on ${assessment.blocks.join(", ")}.`);
  }
  if (!revision) {
    return gate("bid_status", clarification?.status ?? "unknown",
      `No supplier statement is accepted for this package.${clarification?.text ?? ""}`,
      clarification ? null : "An accepted, reviewed supplier statement");
  }
  if (!revision.forecast) {
    return gate("bid_status", "at_risk",
      `A statement is in hand but it is not comparable: ${revision.unknowns[0] ?? "the forecast stays unknown"}.${clarification?.text ?? ""}`);
  }
  const claim = revision.certainty ? `the supplier claims ${revision.certainty}` : "the supplier's certainty is not stated";
  if (assessment?.gaps.length) {
    return gate("bid_status", "at_risk",
      `One cited statement is in hand and ${claim}; it leaves ${assessment.gaps.join(", ")} open, so it is not a commitment.` +
      `${clarification?.text ?? ""}`);
  }
  return gate("bid_status", clarification?.status ?? "in_hand",
    `One cited supplier statement is in hand and ${claim}. It is still not a commitment.${clarification?.text ?? ""}`);
}

function approval(decision: ReleaseReadinessInput["decision"]): ReleaseGate {
  if (!decision) return gate("approval", "unknown", "No release decision is recorded.",
    "An approved decision for the exact request in hand");
  if (decision.status === "stale") {
    return gate("approval", "blocked",
      "The recorded approval does not cover the current forecast revision; a renewed exact approval is required.");
  }
  if (decision.status === "draft") {
    return gate("approval", "at_risk", "The decision is drafted and has not been approved.");
  }
  const who = decision.approvedByName ?? "a recorded approver";
  const when = decision.approvedAt ? ` on ${decision.approvedAt.toISOString().slice(0, 10)}` : "";
  return gate("approval", "met", `Approved by ${who}${when} for the exact frozen payload.`);
}

function releaseMilestone(baseline: ProcurementBaseline | null): { gate: ReleaseGate; latestReleaseWeek: number | null;
  plannedWeek: number | null } {
  if (!baseline) return { gate: gate("release_milestone", "unknown", "No procurement baseline is recorded.",
    "A baseline with its start, need-by and assumed lead"), latestReleaseWeek: null, plannedWeek: null };
  const requiredWeek = baseline.requiredWeek.value;
  const overlap = baseline.dependency.kind === "overlap" ? baseline.dependency.weeks : 0;
  const latestReleaseWeek = requiredWeek - (baseline.originalLeadWeeks.value - overlap);
  const plannedWeek = baseline.dependency.kind === "unknown" ? null
    : baseline.startWeek.value + baseline.originalLeadWeeks.value - overlap;
  if (plannedWeek === null) {
    return { gate: gate("release_milestone", "unknown", "The plan cannot place the material in a week while the relationship is unknown.",
      "The dependency relationship between this package and the work it waits on"), latestReleaseWeek, plannedWeek };
  }
  if (latestReleaseWeek < baseline.startWeek.value) {
    return { gate: gate("release_milestone", "at_risk",
      `The latest release week is ${latestReleaseWeek}, before the recorded start week ${baseline.startWeek.value}; ` +
      `the assumed ${baseline.originalLeadWeeks.value}-week lead cannot meet need week ${requiredWeek}.`,
    ), latestReleaseWeek, plannedWeek };
  }
  return { gate: gate("release_milestone", "met",
    `Releasing by week ${latestReleaseWeek} keeps need week ${requiredWeek} at the assumed lead; ` +
    `the plan places it in week ${plannedWeek}.`), latestReleaseWeek, plannedWeek };
}

function forecastVersusNeed(input: ReleaseReadinessInput): ReleaseGate {
  const { revision, baseline } = input;
  if (!revision) return gate("forecast_vs_need", "unknown", "No accepted forecast revision is recorded.",
    "An accepted forecast revision built from a reviewed reply");
  const requiredWeek = baseline?.requiredWeek.value ?? null;
  if (!revision.forecast) {
    return gate("forecast_vs_need", "unknown", `The forecast stays unknown: ${revision.unknowns[0] ?? "evidence is incomplete"}.`,
      revision.unknowns[0] ?? "Evidence covering the missing fields");
  }
  const { week, weeksBeyondNeed } = revision.forecast;
  if (weeksBeyondNeed === 0) {
    return gate("forecast_vs_need", "met", `Forecast week ${week} meets need week ${requiredWeek ?? "recorded"}.`);
  }
  return gate("forecast_vs_need", "late",
    `Forecast week ${week} is ${weeksBeyondNeed} week${weeksBeyondNeed === 1 ? "" : "s"} past need week ${requiredWeek ?? "recorded"}.`);
}

const rank: Record<ReleaseGateStatus, number> =
  { blocked: 0, late: 1, at_risk: 1, unknown: 2, in_hand: 3, met: 4 };

export function releaseReadiness(input: ReleaseReadinessInput): ReleaseReadiness {
  const milestone = releaseMilestone(input.baseline);
  const gates = [releaseBasis(input.baseline), bidStatus(input), approval(input.decision), milestone.gate,
    forecastVersusNeed(input)];
  const worst = gates.reduce<ReleaseGate>((lowest, item) => rank[item.status] < rank[lowest.status] ? item : lowest, gates[0]!);
  const state: ReleaseReadinessState = worst.status === "blocked" ? "blocked"
    : worst.status === "at_risk" || worst.status === "late" ? "at_risk"
      : worst.status === "unknown" ? "incomplete" : "ready";
  return {
    state, gates,
    latestReleaseWeek: milestone.latestReleaseWeek,
    plannedWeek: milestone.plannedWeek,
    requiredWeek: input.baseline?.requiredWeek.value ?? null,
    ruleVersion: "release-readiness-v1",
  };
}

/** The line the register prints for the record, so no screen has to invent its own wording. */
export function releaseReadinessLine(readiness: ReleaseReadiness | null): string {
  if (!readiness) return "No release-readiness record: no baseline is recorded for this package.";
  const worst = readiness.gates.filter((item) => item.status !== "met" && item.status !== "in_hand");
  if (!worst.length) return "Ready to release on the recorded facts; nothing here approves a release.";
  const reason = worst[0]!;
  const prefix = reason.status === "blocked" ? "Blocked"
    : reason.status === "late" ? "Past need" : readiness.state === "at_risk" ? "At risk" : "Incomplete";
  return `${prefix}: ${reason.label.toLowerCase()} — ${reason.basis}`;
}
