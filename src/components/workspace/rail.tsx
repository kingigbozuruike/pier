import type { ReactNode } from "react";
import { Brand } from "./brand";
import { PrimaryNav } from "./nav";

/** Rail contents shared by the desktop sidebar and the mobile drawer. */
export function RailContents({ workspace, footer, intakeReview }: { workspace?: string; footer?: ReactNode; intakeReview?: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain">
      <div className="flex min-h-13 shrink-0 items-center px-4 py-2 pr-12 lg:pr-4">
        <Brand workspace={workspace} />
      </div>
      <div className="shrink-0 pt-2">
        <PrimaryNav intakeReview={intakeReview} />
      </div>
      {footer ? <div className="mt-auto shrink-0 space-y-3 border-t border-divider p-3">{footer}</div> : null}
    </div>
  );
}
