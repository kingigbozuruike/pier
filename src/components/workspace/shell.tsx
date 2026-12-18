import { FlaskConical } from "lucide-react";
import type { ReactNode } from "react";
import { Brand } from "./brand";
import { MobileNav } from "./mobile-nav";
import { SectionLabel } from "./nav";
import { RailContents } from "./rail";

/**
 * Workspace frame: a 232px rail on desktop, a drawer below 1024px, and a work column with the
 * environment strip, a 52px top bar and the page content.
 */
export function WorkspaceShell({
  workspace,
  railFooter,
  synthetic,
  intakeReview,
  children,
}: {
  workspace?: string;
  railFooter?: ReactNode;
  synthetic: boolean;
  intakeReview?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[232px_minmax(0,1fr)]">
      <aside
        aria-label="Workspace"
        className="sticky top-0 hidden h-dvh border-r border-divider bg-rail lg:block"
      >
        <RailContents workspace={workspace} footer={railFooter} intakeReview={intakeReview} />
      </aside>
      <div className="flex min-w-0 flex-col">
        {synthetic ? (
          <section aria-label="Workspace notice">
            <div
              role="note"
              className="flex items-start justify-center gap-2 bg-warning-fill px-4 py-1.5 text-xs font-medium text-warning sm:items-center"
            >
              <FlaskConical aria-hidden="true" className="mt-px size-3.5 shrink-0 sm:mt-0" />
              <span>Local synthetic workspace. Use invented data only: no real supplier, pricing or customer documents.</span>
            </div>
          </section>
        ) : null}
        <header className="sticky top-0 z-30 flex h-13 shrink-0 items-center gap-3 border-b border-divider bg-canvas px-4 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3 lg:hidden">
            <MobileNav>
              <RailContents workspace={workspace} footer={railFooter} intakeReview={intakeReview} />
            </MobileNav>
            <Brand />
            <span aria-hidden="true" className="h-4 w-px bg-divider" />
          </div>
          <SectionLabel intakeReview={intakeReview} />
        </header>
        <main id="main" tabIndex={-1} className="flex-1 scroll-mt-13 px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8">
          <div className="mx-auto max-w-7xl">{children}</div>
        </main>
      </div>
    </div>
  );
}
