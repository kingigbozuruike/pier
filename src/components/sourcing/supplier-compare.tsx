"use client";

import { Bookmark, Columns3, TriangleAlert } from "lucide-react";
import { useRef, useState, type RefObject } from "react";
import { Callout, EmptyState } from "../ui";
import { ReviewDialog } from "./review-dialog";
import { useReviewWorkspace, type SupplierPin } from "./review-workspace";
import { exclusionLabel, focusedRoutes, plannedContact, routingLabel, type SupplierRow } from "./supplier-evidence";

export function PinSupplier({ row, lotNo, pinned, onPin }: {
  row: Pick<SupplierRow, "supplierId" | "name">;
  lotNo: number | null;
  pinned: boolean;
  onPin: (pin: SupplierPin, trigger: HTMLElement) => void;
}) {
  return <button type="button" className="btn btn-ghost shrink-0 px-2" aria-pressed={pinned}
    aria-label={`${pinned ? "Remove" : "Save"} ${row.name} ${pinned ? "from" : "for"} comparison`}
    onClick={(event) => onPin({ supplierId: row.supplierId, lotNo }, event.currentTarget)}>
    <Bookmark aria-hidden="true" className={`size-4 ${pinned ? "fill-current text-link" : "text-muted"}`} />
  </button>;
}

export function useCompareTools(rows: SupplierRow[], heading: RefObject<HTMLHeadingElement | null>) {
  const { pins, togglePin } = useReviewWorkspace();
  const [dialog, setDialog] = useState<"compare" | "full" | null>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const onPin = (pin: SupplierPin, target: HTMLElement) => {
    if (!togglePin(pin)) {
      trigger.current = target;
      setDialog("full");
    }
  };
  const close = () => {
    setDialog(null);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
      else heading.current?.focus();
    });
  };
  return {
    onPin,
    isPinned: (id: string) => pins.some((pin) => pin.supplierId === id),
    button: <button type="button" className="btn btn-secondary" aria-haspopup="dialog" onClick={(event) => {
      trigger.current = event.currentTarget;
      setDialog("compare");
    }}>
      <Columns3 aria-hidden="true" className="size-4" />Compare <span className="rounded bg-rail px-1.5 tabular-nums">{pins.length}</span>
    </button>,
    dialog: dialog && <ReviewDialog title="Compare suppliers" wide onClose={close}>
      <div className="space-y-4 p-4 sm:p-5">
        <p className="text-sm text-muted">Evidence as planned. Pins are for this review only. They don’t change routing or the RFQ batch.</p>
        {dialog === "full" && <Callout role="status" tone="warning" title="Comparison full">
          <p className="flex gap-2"><TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />Remove a bookmark to make room.</p>
        </Callout>}
        {pins.length === 0 ? <EmptyState title="No suppliers pinned">Use the bookmark beside a supplier to add it here.</EmptyState> :
          <ul className="grid gap-3 min-[701px]:grid-cols-3">
            {pins.map((pin) => {
              const row = rows.find((supplier) => supplier.supplierId === pin.supplierId);
              if (!row) return null;
              const routes = focusedRoutes(row, pin.lotNo);
              const { label, contact } = plannedContact(row, routes);
              return <li key={row.supplierId} className="min-w-0 rounded-lg border border-divider bg-rail p-3 text-sm">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold [overflow-wrap:anywhere]">{row.name}</h3>
                  <PinSupplier row={row} lotNo={pin.lotNo} pinned onPin={(target) => {
                    togglePin(target);
                    setDialog("compare");
                    requestAnimationFrame(() => document.getElementById("close-supplier-comparison")?.focus());
                  }} />
                </div>
                <dl className="mt-2 space-y-2">
                  <div><dt className="font-medium">Material and routing</dt>
                    <dd className="text-muted">{routes.length ? <ul className="space-y-1">{routes.map(({ lotNo, lotName, candidate }) =>
                      <li key={lotNo}>{lotName} · {routingLabel(candidate)}{candidate.decision === "excluded" ? ` — ${exclusionLabel(candidate)}` : ""}
                        {candidate.preference?.preference === "preferred" ? " · Preferred" : ""}</li>)}</ul> : routingLabel()}</dd></div>
                  <div><dt className="font-medium">Service ZIP prefixes</dt><dd className="text-muted [overflow-wrap:anywhere]">{row.servicePostalPrefixes.join(", ") || "None recorded"}</dd></div>
                  <div><dt className="font-medium">{label}</dt>
                    <dd className="text-muted [overflow-wrap:anywhere]">{contact ? `${contact.name} <${contact.email}>` : "None designated"}</dd></div>
                </dl>
              </li>;
            })}
          </ul>}
        <button id="close-supplier-comparison" className="btn btn-secondary" type="button" onClick={close}>Back to suppliers</button>
      </div>
    </ReviewDialog>,
  };
}
