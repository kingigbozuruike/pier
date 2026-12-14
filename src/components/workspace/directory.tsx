import { ArrowUpRight, type LucideIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { isRedesignedThemePreviewEnabled } from "@/components/theme/preview";
import { Card, EmptyState } from "@/components/ui";

export function DirectorySurface({ children }: { children: ReactNode }) {
  return <div className="wrap-anywhere" data-theme-preview={isRedesignedThemePreviewEnabled() ? "" : undefined}>{children}</div>;
}

export function DirectoryLoading({ title, label }: { title: string; label: string }) {
  return (
    <Card>
      <div className="rounded-t-xl border-b border-divider bg-rail px-4 py-3 text-xs font-semibold text-muted">
        {title}
      </div>
      <div role="status" className="px-4 py-8 text-center text-sm text-muted">{label}</div>
    </Card>
  );
}

export function DirectoryEmpty({
  icon: Icon, title, description, action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <Card className="py-4">
      <div className="mx-auto mt-6 grid size-12 place-items-center rounded-xl border border-divider bg-rail text-link">
        <Icon aria-hidden="true" className="size-5" />
      </div>
      <EmptyState title={title}>
        <p>{description}</p>
        {action ? <div className="mt-4">{action}</div> : null}
      </EmptyState>
    </Card>
  );
}

export function DirectoryRow({
  href, icon: Icon, name, description, status,
}: {
  href: string;
  icon: LucideIcon;
  name: string;
  description: ReactNode;
  status?: ReactNode;
}) {
  return (
    <li>
      <Link
        href={href}
        className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-hover focus-visible:outline-offset-[-3px] sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
      >
        <span className="grid size-9 place-items-center rounded-lg bg-rail text-link">
          <Icon aria-hidden="true" className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="block font-medium break-words text-fg">{name}</span>
          <span className="mt-0.5 block text-row break-words text-muted">{description}</span>
        </span>
        {status ? <span className="col-start-2 row-start-2 flex flex-wrap items-center gap-2 sm:col-start-3 sm:row-start-1">{status}</span> : null}
        <ArrowUpRight aria-hidden="true" className="col-start-3 row-start-1 size-4 text-muted sm:col-start-4" />
      </Link>
    </li>
  );
}
