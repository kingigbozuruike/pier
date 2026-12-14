import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { UserRoundX } from "lucide-react";
import type { Metadata } from "next";
import { Fragment, type ReactNode } from "react";
import { IdentitySwitcher } from "@/components/identity-switcher";
import { AppearanceSelect } from "@/components/theme/appearance-select";
import { isRedesignedThemePreviewEnabled, isThemePreviewEnabled } from "@/components/theme/preview";
import { ThemeProvider } from "@/components/theme/provider";
import { IdentitySummary } from "@/components/workspace/identity";
import { WorkspaceShell } from "@/components/workspace/shell";
import { StatusPage } from "@/components/workspace/status-page";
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
  const local = config.mode === "local";
  const actor = await getSessionProvider().getActor();
  const identities = local ? await listLocalIdentities() : [];
  const previewEnabled = isThemePreviewEnabled();
  const AppearanceProvider = previewEnabled ? ThemeProvider : Fragment;

  const railFooter = (
    <>
      {actor ? <IdentitySummary name={actor.displayName} role={actor.role} /> : null}
      {local && actor ? (
        <IdentitySwitcher
          current={`${actor.userId}:${actor.orgId}`}
          options={identities.map((i) => ({
            value: `${i.userId}:${i.orgId}`,
            label: `${i.displayName} · ${i.orgName}`,
          }))}
        />
      ) : null}
      {isRedesignedThemePreviewEnabled() ? <AppearanceSelect /> : null}
    </>
  );

  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning={previewEnabled}
    >
      <body className="min-h-dvh">
        <a href="#main" className="sr-only text-fg focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-panel focus:px-3 focus:py-2">
          Skip to content
        </a>
        <AppearanceProvider>
          <WorkspaceShell
            workspace={actor?.orgName}
            synthetic={local}
            railFooter={actor ? railFooter : undefined}
          >
            {actor ? (
              children
            ) : (
              <StatusPage icon={UserRoundX} title="No buyer identity">
                Run <code className="font-mono text-fg">npm run db:seed</code> and reload.
              </StatusPage>
            )}
          </WorkspaceShell>
        </AppearanceProvider>
      </body>
    </html>
  );
}
