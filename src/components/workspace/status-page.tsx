import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** Full-width message for error, not-found and missing-identity states inside the workspace. */
export function StatusPage({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center py-16 text-center sm:py-24">
      <span className="grid size-11 place-items-center rounded-xl border border-divider bg-panel text-muted">
        <Icon aria-hidden="true" className="size-5" />
      </span>
      <h1 className="mt-4 text-base font-semibold text-fg">{title}</h1>
      {children ? <div className="mt-1 text-sm text-muted">{children}</div> : null}
      {action ? <div className="mt-6">{action}</div> : null}
    </div>
  );
}
