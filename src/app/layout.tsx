import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { IdentitySwitcher } from "@/components/identity-switcher";
import { isThemePreviewEnabled } from "@/components/theme/preview";
import { ThemeProvider } from "@/components/theme/provider";
import { getSessionProvider, listLocalIdentities } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Pier", template: "%s · Pier" },
  description: "Takeoff to quote decision for one material package.",
};

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const config = getConfig();
  const actor = await getSessionProvider().getActor();
  const identities = config.mode === "local" ? await listLocalIdentities() : [];
  const previewEnabled = isThemePreviewEnabled();
  const AppearanceProvider = previewEnabled ? ThemeProvider : Fragment;

  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning={previewEnabled}
    >
      <body className="min-h-screen">
        <a href="#main" className="sr-only text-fg focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-panel focus:px-3 focus:py-2">
          Skip to content
        </a>
        <header className="bg-pier-900 text-white">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-6 py-3">
            <div className="flex items-center gap-6">
              <Link href="/" className="text-lg font-semibold tracking-tight">
                Pier
              </Link>
              <nav aria-label="Primary" className="flex items-center gap-4 text-sm text-white/80">
                <Link href="/" className="hover:text-white">
                  Projects
                </Link>
                <Link href="/suppliers" className="hover:text-white">
                  Suppliers
                </Link>
              </nav>
            </div>
            <div className="flex items-center gap-3 text-sm">
              {actor ? <span className="hidden text-white/80 sm:inline">{actor.orgName}</span> : null}
              {config.mode === "local" && actor ? (
                <IdentitySwitcher
                  current={`${actor.userId}:${actor.orgId}`}
                  options={identities.map((i) => ({
                    value: `${i.userId}:${i.orgId}`,
                    label: `${i.displayName} · ${i.orgName}`,
                  }))}
                />
              ) : actor ? (
                <span>{actor.displayName}</span>
              ) : null}
            </div>
          </div>
          {config.mode === "local" ? (
            <div className="bg-amber-100 px-6 py-1.5 text-center text-xs font-medium text-amber-950">
              Local synthetic workspace. Use invented data only: no real supplier, pricing or customer documents.
            </div>
          ) : null}
        </header>
        <main id="main" className="mx-auto max-w-7xl px-6 py-8">
          <AppearanceProvider>
            {actor ? (
              children
            ) : (
              <p className="text-sm text-slate-700">
                No buyer identity is available. Run <code className="font-mono">npm run db:seed</code> and reload.
              </p>
            )}
          </AppearanceProvider>
        </main>
      </body>
    </html>
  );
}
