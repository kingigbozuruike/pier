import type { ReasonCode } from "./planner";
import type { RunView } from "./service";

export const REASON_TEXT: Record<ReasonCode, string> = {
  qualified_for_category: "qualified for this category",
  serves_delivery_area: "delivers to the site's postal area",
  pickup_no_area_check: "pickup job, so service area does not apply",
  designated_rfq_contact: "has a designated RFQ contact",
  only_active_contact: "has exactly one active contact",
  contractor_preferred: "contractor preferred",
  contractor_do_not_use: "contractor marked do-not-use",
  cannot_supply_lines: "cannot supply every line in the lot",
  outside_service_area: "does not deliver to the site's postal area",
  service_area_unknown: "no service area on file",
  no_delivery_postal_code: "the job has no delivery postal code",
  no_active_contact: "no active contact",
  rfq_contact_not_designated: "several contacts and none designated for RFQs",
  within_competitor_limit: "within the per-lot invite limit",
  over_competitor_limit: "eligible, but over the per-lot invite limit",
};

/** Plain-text decision trace of a run: what was grouped, who was picked or excluded and why. */
export function renderDecisionTrace(view: RunView): string {
  const out: string[] = [];
  const line = new Map(view.lines.map((l) => [l.id, l]));
  out.push(`Sourcing run ${view.id}`);
  out.push(`Job ${view.project.jobReference ?? "-"} / ${view.project.name} / package "${view.packageName}" scope rev ${view.revisionNo}`);
  out.push(`Status: ${view.status}`);
  out.push(
    `Job context: ${view.job.currency}, need by ${view.job.needBy}, ${view.job.deliveryBasis}` +
      `${view.job.deliveryLocation ? ` to ${view.job.deliveryLocation}` : ""}${view.job.deliveryPostalCode ? ` (${view.job.deliveryPostalCode})` : ""}` +
      `${view.job.responseDue ? `, quotes due ${view.job.responseDue}` : ""}`,
  );
  out.push(`Pinned: takeoff sha256 ${view.takeoffSha256.slice(0, 12)}, ${view.plannerVersion ?? "-"} / ${view.policyVersion ?? "-"}, input ${view.inputSha256?.slice(0, 12) ?? "-"}, plan ${view.outputSha256?.slice(0, 12) ?? "-"}`);
  const plan = view.plan;
  if (plan) {
    const s = plan.summary;
    out.push(
      `Summary: ${s.linesInLots}/${s.linesInScope} in-scope lines in ${s.lots} lots (${s.readyLots} ready, ${s.thinLots} thin, ${s.blockedLots} blocked); ` +
        `${s.linesNeedingAttention} line(s) need attention; ${s.suppliersInvited} supplier request(s) proposed`,
    );
    for (const lot of plan.lots) {
      out.push("");
      out.push(`Lot ${lot.lotNo}: ${lot.categoryName} [${lot.categoryCode}] - ${lot.coverage}, ${lot.eligibleCount} eligible, ${lot.invitedCount} invited`);
      for (const l of lot.lines) {
        const t = line.get(l.lineId);
        out.push(`  line ${l.position} (row ${t?.sourceRowNumber ?? "-"}): ${t?.description} - ${t?.quantity} ${t?.unit}; matched "${l.matchedTerms.join('", "')}"`);
      }
      for (const c of lot.candidates) {
        const label = c.decision === "invited" ? `INVITED #${c.rank}` : c.decision === "eligible_not_invited" ? `not invited #${c.rank}` : "excluded";
        const why = c.reasons.map((r) => REASON_TEXT[r]).join("; ");
        out.push(`  ${label.padEnd(14)} ${c.supplierName}${c.contact ? ` -> ${c.contact.name} <${c.contact.email}>` : ""}: ${why}`);
      }
    }
    out.push("");
    out.push("Original proposed batch at planning (waiting for one approval; nothing has been sent at this point — see workflow below for later outcomes):");
    for (const r of plan.proposedRequests) {
      out.push(`  ${r.supplierName} -> ${r.contact.email}: lots ${r.lotNos.join(", ")}, ${r.lineIds.length} line(s)`);
    }
  }
  if (view.exceptions.length > 0) {
    out.push("");
    out.push("Exceptions:");
    for (const e of view.exceptions) out.push(`  [${e.severity}] ${e.kind}: ${e.message}`);
  }
  out.push("");
  out.push("Workflow:");
  for (const e of view.events) out.push(`  ${e.occurredAt.toISOString()} ${e.from ?? "-"} -> ${e.to} by ${e.actor}: ${e.reason}`);
  return out.join("\n") + "\n";
}
