"use client";

import type { PlannedSupplier, QueueCandidate, QueueLot } from "@/server/sourcing/review-queue";
import { REASON_TEXT } from "@/server/sourcing/trace";
import { ReviewDialog } from "./review-dialog";

export const SUPPLIER_GROUPS = [
  { key: "invited", label: "Proposed" },
  { key: "eligible_not_invited", label: "Eligible, not invited" },
  { key: "excluded", label: "Excluded" },
] as const;
const SHORT_REASON: Partial<Record<keyof typeof REASON_TEXT, string>> = {
  contractor_do_not_use: "Do not use",
  cannot_supply_lines: "Cannot supply all lines",
  outside_service_area: "Outside service area",
  service_area_unknown: "Service area unknown",
  no_active_contact: "No active contact",
  rfq_contact_not_designated: "RFQ contact not designated",
  no_delivery_postal_code: "No delivery ZIP",
};

export type SupplierRoute = { lotNo: number; lotName: string; candidate: QueueCandidate };
export type SupplierRow = PlannedSupplier & { routes: SupplierRoute[] };

export function supplierRows(suppliers: PlannedSupplier[], lots: QueueLot[]): SupplierRow[] {
  const routes = new Map<string, SupplierRoute[]>();
  for (const lot of lots) for (const candidate of lot.candidates) {
    const supplierRoutes = routes.get(candidate.supplierId) ?? [];
    supplierRoutes.push({ lotNo: lot.lotNo, lotName: lot.categoryName, candidate });
    routes.set(candidate.supplierId, supplierRoutes);
  }
  return suppliers.map((supplier) => ({ ...supplier, routes: routes.get(supplier.supplierId) ?? [] }));
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function routingLabel(candidate?: QueueCandidate) {
  return SUPPLIER_GROUPS.find((group) => group.key === candidate?.decision)?.label ?? "Not qualified for these lots";
}

export function exclusionLabel(candidate: QueueCandidate) {
  const reason = candidate.reasons[0];
  return reason ? SHORT_REASON[reason] ?? REASON_TEXT[reason] : "Not eligible";
}

export function focusedRoutes(row: SupplierRow, lotNo: number | null) {
  return lotNo === null ? row.routes : row.routes.filter((route) => route.lotNo === lotNo);
}

export function plannedContact(row: SupplierRow, routes: SupplierRoute[]) {
  const invited = routes.find((route) => route.candidate.decision === "invited");
  if (invited) return { label: "Planned RFQ recipient", contact: invited.candidate.plannedContact ?? row.rfqContact };
  const excluded = routes.every((route) => route.candidate.decision === "excluded");
  return {
    label: excluded ? "Directory contact as planned (not an RFQ recipient for this scope)" : "Directory RFQ contact as planned",
    contact: row.rfqContact,
  };
}

export function SupplierEvidence({ row, lotNo, onClose }: { row: SupplierRow; lotNo: number | null; onClose: () => void }) {
  const routes = focusedRoutes(row, lotNo);
  const { label, contact } = plannedContact(row, routes);
  return <ReviewDialog title={row.name} onClose={onClose}>
    <div className="space-y-4 p-5 text-sm">
      <dl className="space-y-3 rounded-lg border border-divider bg-rail p-3">
        <div><dt className="font-semibold">Service ZIP prefixes as planned</dt>
          <dd className="text-muted [overflow-wrap:anywhere]">{row.servicePostalPrefixes.join(", ") || "None recorded"}</dd></div>
        <div><dt className="font-semibold">{label}</dt>
          <dd className="text-muted [overflow-wrap:anywhere]">{contact ? `${contact.name} <${contact.email}>` : "None designated"}</dd></div>
      </dl>
      <section aria-label="Routing evidence">
        <h3 className="font-semibold">Why Pier routed it this way</h3>
        {!routes.length && <p className="mt-2 text-muted">Not qualified for these lots in the planning snapshot.</p>}
        {routes.map(({ lotNo: routeLot, lotName, candidate }) => <div key={routeLot} className="mt-3 border-t border-divider pt-3">
          <p className="font-semibold">{lotName} · {routingLabel(candidate)}</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">{candidate.reasons.map((reason) => <li key={reason}>{sentence(REASON_TEXT[reason])}</li>)}</ul>
          {candidate.detail.doNotUseReason && <p className="mt-2"><strong>Do not use:</strong> {candidate.detail.doNotUseReason}</p>}
          {candidate.preference?.preference === "preferred" && <p className="mt-2"><strong>Preferred:</strong> {candidate.preference.reason}</p>}
        </div>)}
      </section>
      <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>
    </div>
  </ReviewDialog>;
}
