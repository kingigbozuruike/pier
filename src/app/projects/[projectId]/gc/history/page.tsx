import Link from "next/link";
import { notFound } from "next/navigation";
import { getSessionProvider } from "@/server/auth/session";
import { requireProject } from "@/server/access";
import { getPool } from "@/server/db/pool";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { pilotContext } from "@/server/live-pilot/screen";
import { loadPilotWork } from "@/server/live-pilot/register";
import { pilotCopy } from "@/server/live-pilot/copy";
import { nativeNotFound } from "@/server/not-found";
import { AppError } from "@/server/errors";

export const metadata = { title: "Procurement history" };

/**
 * What was asked and what came back, one line each, in the words a person on the job reads.
 *
 * The screen keeps the history one link away instead of on it: a request, the answer to it and the
 * question that followed are recorded with the day they happened, and nothing here is the email body.
 */
export default async function PilotHistoryPage({ params }: { params: Promise<{ projectId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, "local")) nativeNotFound();
  const { projectId } = await params;
  const project = await requireProject(getPool(), actor!, projectId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  const ctx = await pilotContext(actor!);
  const work = await loadPilotWork(ctx, projectId);
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const entries = work.inquiries.flatMap((inquiry) => [
    ...(inquiry.sentOn ? [{ id: `${inquiry.id}-sent`, when: inquiry.sentOn,
      line: pilotCopy.history.sent(inquiry.company, inquiry.label) }] : []),
    ...(inquiry.status === "answered"
      ? [{ id: `${inquiry.id}-answered`, when: inquiry.answeredOn,
        line: inquiry.declined !== null ? pilotCopy.history.declined(inquiry.company) : pilotCopy.history.answered(inquiry.company) }] : []),
  ]).concat(work.items.filter((item) => item.askedOn !== null).map((item) => ({ id: item.id,
    when: item.state === "answered" ? item.answeredOn ?? item.askedOn : item.askedOn,
    line: item.state === "answered" ? pilotCopy.history.questionAnswered(item.text) : pilotCopy.history.questionOpen(item.text) })));
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6">
      <header>
        <h1 className="text-sm font-semibold tracking-widest text-muted uppercase">{pilotCopy.work.history}</h1>
        <p className="mt-3 text-xl font-semibold text-fg">{project.name}</p>
        {project.jobReference ? <p className="text-sm text-muted">{pilotCopy.project.job(project.jobReference)}</p> : null}
      </header>
      {entries.length ? (
        <ul className="space-y-2 text-sm">
          {entries.map((entry) => (
            <li key={entry.id} className="flex flex-wrap gap-x-3">
              <span className="text-muted">{entry.when ? day.format(entry.when) : ""}</span>
              <span className="text-fg">{entry.line}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted">{pilotCopy.history.empty}</p>}
      <p>
        <Link className="rounded-sm text-sm text-link hover:underline" href="/">{pilotCopy.history.back}</Link>
      </p>
    </div>
  );
}
