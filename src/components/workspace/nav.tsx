"use client";

import { Building2, FolderKanban, Inbox, PackageSearch, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  intakeReview?: boolean;
  matches: (pathname: string) => boolean;
}

const NAV_ITEMS: NavItem[] = [
  {
    href: "/",
    label: "Projects",
    icon: FolderKanban,
    matches: (p) => p === "/" || p.startsWith("/projects"),
  },
  {
    href: "/sourcing",
    label: "Sourcing",
    icon: PackageSearch,
    matches: (p) => p.startsWith("/sourcing"),
  },
  {
    href: "/suppliers",
    label: "Suppliers",
    icon: Building2,
    matches: (p) => p.startsWith("/suppliers"),
  },
  {
    href: "/gc-intake",
    label: "Intake review",
    icon: Inbox,
    intakeReview: true,
    matches: (p) => p === "/gc-intake" || p.startsWith("/gc-intake/"),
  },
];

export function currentSection(pathname: string, intakeReview = false): string | null {
  if (pathname.startsWith("/design-system")) return "Design system";
  return NAV_ITEMS.find((item) => (!item.intakeReview || intakeReview) && item.matches(pathname))?.label ?? null;
}

export function PrimaryNav({ intakeReview }: { intakeReview?: boolean }) {
  const pathname = usePathname();

  return (
    <nav aria-label="Primary" className="px-2">
      <ul className="space-y-0.5">
        {NAV_ITEMS.filter((item) => !item.intakeReview || intakeReview).map(({ href, label, icon: Icon, matches }) => {
          const current = matches(pathname);
          return (
            <li key={href}>
              <Link
                href={href}
                aria-current={current ? "page" : undefined}
                className={`flex min-h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm motion-safe:transition-colors motion-safe:duration-[140ms] pointer-coarse:min-h-11 ${
                  current ? "bg-(--pier-current) font-semibold text-fg" : "font-medium text-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <Icon aria-hidden="true" className={`size-4 shrink-0 ${current ? "text-primary" : ""}`} />
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export function SectionLabel({ intakeReview }: { intakeReview?: boolean }) {
  const section = currentSection(usePathname(), intakeReview);
  return section ? <span className="truncate text-sm font-medium text-fg">{section}</span> : null;
}
