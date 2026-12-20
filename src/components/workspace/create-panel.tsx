"use client";

import { Plus, X } from "lucide-react";
import { useId, useRef, type ReactNode } from "react";

export function CreatePanel({
  title, description, children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  // A scrollable form is itself focusable in Chromium, so the panel puts the cursor on the first
  // real field instead of letting the browser stop at the scroll container.
  const open = () => {
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLElement>("[data-autofocus], input:not([type='hidden']), select, textarea")?.focus();
  };

  return (
    <>
      <button type="button" className="btn btn-primary" aria-haspopup="dialog" onClick={open}>
        <Plus aria-hidden="true" className="size-4" />
        {title}
      </button>
      <dialog
        ref={dialog}
        aria-labelledby={id}
        aria-describedby={`${id}-description`}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overscroll-contain rounded-xl border border-divider bg-panel text-left text-fg shadow-2xl backdrop:bg-black/50"
      >
        <div className="border-b border-divider bg-rail py-4 pr-14 pl-5">
          <h2 id={id} className="text-base font-semibold">{title}</h2>
          <p id={`${id}-description`} className="mt-1 text-sm text-muted">{description}</p>
        </div>
        {children}
        <button
          type="button"
          className="btn btn-ghost absolute top-3 right-3 size-9 p-0"
          aria-label={`Close ${title.toLowerCase()}`}
          onClick={() => dialog.current?.close()}
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </dialog>
    </>
  );
}
