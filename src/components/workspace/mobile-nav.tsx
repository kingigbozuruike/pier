"use client";

import { Menu, X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

/** Below the desktop breakpoint the rail becomes a modal drawer; native <dialog> handles focus and Escape. */
export function MobileNav({ children }: { children: ReactNode }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const [openedAt, setOpenedAt] = useState(pathname);

  if (open && pathname !== openedAt) {
    setOpen(false);
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) {
      dialog.close();
      triggerRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 64rem)");
    const closeOnDesktop = () => {
      if (desktop.matches) setOpen(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn-ghost -ml-2 size-9 p-0 pointer-coarse:size-11"
        aria-label="Open navigation"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpenedAt(pathname);
          setOpen(true);
        }}
      >
        <Menu aria-hidden="true" className="size-5" />
      </button>
      <dialog
        ref={dialogRef}
        aria-label="Navigation"
        className="workspace-drawer"
        onClose={() => setOpen(false)}
        onClick={(event) => {
          const target = event.target as Element;
          if (target === event.currentTarget || target.closest("a[href]")) setOpen(false);
        }}
      >
        {open ? (
          <div className="relative flex h-full flex-col">
            <button
              type="button"
              className="btn btn-ghost absolute top-3 right-2 size-9 p-0 pointer-coarse:size-11"
              aria-label="Close navigation"
              onClick={() => setOpen(false)}
            >
              <X aria-hidden="true" className="size-5" />
            </button>
            {children}
          </div>
        ) : null}
      </dialog>
    </>
  );
}
