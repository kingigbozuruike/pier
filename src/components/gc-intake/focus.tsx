"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

export function IntakeHeading({ id, as: Heading, focus, children, className }: {
  id?: string; as: "h1" | "h2"; focus: boolean; children: ReactNode; className?: string;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focus) heading.current?.focus({ preventScroll: true });
  }, [focus, children]);
  return <Heading id={id} ref={heading} tabIndex={-1} className={className}>{children}</Heading>;
}

export function IntakeAnnouncement({ message }: { message: string }) {
  const [announced, setAnnounced] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setAnnounced(message), 0);
    return () => clearTimeout(timer);
  }, [message]);
  return <div aria-live="polite" aria-atomic="true" className="sr-only">{announced}</div>;
}
