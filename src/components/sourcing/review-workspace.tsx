"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export type SupplierPin = { supplierId: string; lotNo: number | null };
const MAX_PINS = 3;

type Workspace = {
  selectedLot: number | null;
  selectLot: (lotNo: number | null) => void;
  accepted: Set<string>;
  toggleAcceptance: (warningId: string) => void;
  pins: SupplierPin[];
  togglePin: (pin: SupplierPin) => boolean;
  rejectedBatch: { key: string; message: string } | null;
  setRejectedBatch: (rejected: { key: string; message: string } | null) => void;
};

const ReviewWorkspaceContext = createContext<Workspace | null>(null);

export function SupplierReviewWorkspace({ children }: { children: ReactNode }) {
  const [selectedLot, selectLot] = useState<number | null>(null);
  const [accepted, setAccepted] = useState<Set<string>>(() => new Set());
  const [pins, setPins] = useState<SupplierPin[]>([]);
  const [rejectedBatch, setRejectedBatch] = useState<Workspace["rejectedBatch"]>(null);

  const toggleAcceptance = (warningId: string) => setAccepted((previous) => {
    const next = new Set(previous);
    if (next.has(warningId)) next.delete(warningId);
    else next.add(warningId);
    return next;
  });
  const togglePin = (pin: SupplierPin) => {
    if (pins.some((item) => item.supplierId === pin.supplierId)) {
      setPins(pins.filter((item) => item.supplierId !== pin.supplierId));
      return true;
    }
    if (pins.length >= MAX_PINS) return false;
    setPins([...pins, pin]);
    return true;
  };
  return <ReviewWorkspaceContext.Provider value={{ selectedLot, selectLot, accepted, toggleAcceptance, pins, togglePin, rejectedBatch, setRejectedBatch }}>
    {children}
  </ReviewWorkspaceContext.Provider>;
}

export function useReviewWorkspace() {
  const workspace = useContext(ReviewWorkspaceContext);
  if (!workspace) throw new Error("Supplier review requires a run-scoped workspace");
  return workspace;
}

export function useReviewHeading() {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, []);
  return heading;
}
