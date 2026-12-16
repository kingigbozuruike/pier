"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";

export function ReviewDialog({ title, open = true, locked = false, wide = false, onClose, children }: {
  title: string;
  open?: boolean;
  locked?: boolean;
  wide?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const node = dialog.current;
    if (!node || !open) return;
    node.showModal();
    heading.current?.focus();
    return () => node.close();
  }, [open]);

  return <dialog
    ref={dialog}
    aria-labelledby={id}
    onCancel={(event) => {
      event.preventDefault();
      if (!locked) onClose();
    }}
    className={`sourcing-review-dialog fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%-1.75rem)] overflow-y-auto overscroll-contain rounded-xl border border-divider bg-panel text-fg shadow-2xl backdrop:bg-black/50 ${wide ? "max-w-[800px]" : "max-w-xl"}`}
  >
    <div className="flex items-start justify-between gap-3 border-b border-divider bg-rail py-3 pr-3 pl-5">
      <h2 ref={heading} id={id} tabIndex={-1} className="py-1 text-lg font-semibold">{title}</h2>
      <button className="btn btn-ghost min-h-8 px-2 pointer-coarse:min-h-11 pointer-coarse:min-w-11" type="button" aria-label="Close dialog" disabled={locked} onClick={onClose}>
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
    {children}
  </dialog>;
}
