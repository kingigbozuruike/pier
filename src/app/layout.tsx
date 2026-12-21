import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import { KeyRound, UserRoundX } from "lucide-react";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { signInWithPairingCode, signOutOfPilot } from "@/app/pilot-signin/actions";
import { PilotSignIn } from "@/components/auth/pilot-sign-in";
import { IdentitySwitcher } from "@/components/identity-switcher";
import { AppearanceSelect } from "@/components/theme/appearance-select";
import { ThemeProvider } from "@/components/theme/provider";
import { IdentitySummary } from "@/components/workspace/identity";
import { WorkspaceShell } from "@/components/workspace/shell";
import { StatusPage } from "@/components/workspace/status-page";
import { PILOT_SESSION_ADAPTER, pilotSignInConfig } from "@/server/auth/pilot-signin";
import { getSessionProvider, listLocalIdentities } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { hasIntakeReceipts } from "@/server/gc-intake/review-workspace";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Pier", template: "%s · Pier" },
  description: "Takeoff to quote decision for one material package.",
};

export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const config = getConfig();
  const local = config.mode === "local";
  const pilot = config.sessionAdapter === PILOT_SESSION_ADAPTER;
  const actor = await getSessionProvider().getActor();
  const identities = local && !pilot ? await listLocalIdentities() : [];
  // GC intake review is part of the synthetic preview; it needs the fixture operator, so the pilot
  // owner never runs it.
  const intakeReview = local && !pilot && actor?.role === "admin" && await hasIntakeReceipts(actor);

  const railFooter = (
    <>
      {actor ? <IdentitySummary name={actor.displayName} role={actor.role} /> : null}
      {local && !pilot && actor ? (
        <IdentitySwitcher
          current={`${actor.userId}:${actor.orgId}`}
          options={identities.map((i) => ({
            value: `${i.userId}:${i.orgId}`,
            label: `${i.displayName} · ${i.orgName}`,
          }))}
        />
      ) : null}
      {pilot && actor ? (
        <form action={signOutOfPilot}>
          <button type="submit" className="btn btn-secondary btn-sm w-full">
            Sign out
          </button>
        </form>
      ) : null}
      <AppearanceSelect />
    </>
  );

  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <body className="min-h-dvh">
        <a href="#main" className="sr-only text-fg focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded focus:bg-panel focus:px-3 focus:py-2">
          Skip to content
        </a>
        <ThemeProvider>
          <WorkspaceShell
            workspace={actor?.orgName}
            synthetic={local}
            intakeReview={intakeReview}
            pilot={pilot}
            railFooter={pilot ? (
              actor ? (
                <form action={signOutOfPilot}>
                  <button type="submit" className="btn btn-ghost btn-sm">Sign out</button>
                </form>
              ) : null
            ) : railFooter}
          >
            {actor ? (
              children
            ) : pilot ? (
              <StatusPage
                icon={KeyRound}
                title="Pilot sign-in"
                action={<PilotSignIn action={signInWithPairingCode} origin={pilotSignInConfig().origin} />}
              >
                This is the dedicated local pilot workspace. Ask the operator for a one-time pairing code from the
                protected local file.
              </StatusPage>
            ) : (
              <StatusPage icon={UserRoundX} title="No buyer identity">
                {local && process.env.NODE_ENV !== "production" ? (
                  <>Run <code className="font-mono text-fg">npm run db:seed</code> and reload.</>
                ) : "A buyer identity is required to access this workspace."}
              </StatusPage>
            )}
          </WorkspaceShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
