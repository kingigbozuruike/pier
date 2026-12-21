import { getSessionProvider } from "@/server/auth/session";
import { formatCalendarDate, pilotCopy } from "@/server/live-pilot/copy";
import { loadPilotView, pilotContext, requirePilotOperator } from "@/server/live-pilot/screen";
import type { PilotNotice, PilotProject, PilotResearch, PilotView } from "@/server/live-pilot/brief";
import { Badge, Card } from "@/components/ui";
import { NoticeActions, RetryReading } from "./actions";
import { PilotWatcher } from "./watcher";

/**
 * The Live Pilot: one screen, and the one thing that needs a person on it.
 *
 * Before a project exists the screen is a single line, then one notice to approve, then the project.
 * A finished stage collapses to a line; nothing is a tab, a panel or a step to find. The email body is
 * never rendered — a person sees who wrote, which project it is and what Pier read from it.
 */
export default async function LivePilotScreen() {
  const actor = await getSessionProvider().getActor();
  if (!actor) return null;
  requirePilotOperator(actor);
  const view = await (async () => {
    const ctx = await pilotContext(actor);
    return loadPilotView(ctx);
  })();
  const line = view.kind === "waiting" ? pilotCopy.watching
    : view.kind === "reading" ? pilotCopy.reading
      : view.kind === "unavailable" ? view.unavailable
        : null;
  return (
    <div className="mx-auto w-full max-w-3xl">
      <PilotWatcher />
      <header className="mb-8">
        <h1 className="text-xl font-semibold text-fg">{pilotCopy.title}</h1>
        {line ? <p className="mt-3 text-lg text-fg">{line}</p> : null}
      </header>
      {view.kind === "notice" && view.notice ? <Notice notice={view.notice} /> : null}
      {view.kind === "project" && view.line ? (
        <PendingMessage line={view.line} view={view} />
      ) : null}
      {view.kind === "project" && view.project ? <Project project={view.project} research={view.research} /> : null}
      {view.kind === "failed" && view.failure ? (
        <div className="space-y-4">
          <p className="text-lg text-fg">{view.failure.message}</p>
          {view.failure.canRetry && view.failure.ref ? <RetryReading messageRef={view.failure.ref} /> : null}
        </div>
      ) : null}
      {view.kind === "held" && view.held ? <p className="text-lg text-fg">{pilotCopy.held(view.held.sender)}</p> : null}
    </div>
  );
}

/**
 * A newer message beside a project: one line, and the one retry when a retry is left. It never takes
 * the project off the screen, and it never asks for a decision the person does not owe it.
 */
function PendingMessage({ line, view }: { line: "reading" | "failed" | "held"; view: PilotView }) {
  if (line === "reading") return <p className="mb-6 text-sm text-muted">{pilotCopy.reading}</p>;
  if (line === "held" && view.held) {
    return <p className="mb-6 text-sm text-fg">{pilotCopy.held(view.held.sender)}</p>;
  }
  if (!view.failure) return null;
  return (
    <div className="mb-6 space-y-2">
      <p className="text-sm text-fg">{view.failure.message}</p>
      {view.failure.canRetry && view.failure.ref ? <RetryReading messageRef={view.failure.ref} /> : null}
    </div>
  );
}

function Notice({ notice }: { notice: PilotNotice }) {
  return (
    <Card className="overflow-hidden">
      <div className="space-y-4 px-5 py-5 sm:px-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xl font-semibold text-fg">{notice.projectName}</h2>
          {notice.jobReference ? (
            <span className="text-sm text-muted">{pilotCopy.project.job(notice.jobReference)}</span>
          ) : null}
        </div>
        <p className="text-sm text-muted">
          {pilotCopy.from(notice.from)}
          {notice.receivedAt ? ` · ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long",
            timeZone: "UTC" }).format(notice.receivedAt)}` : null}
          {" · "}{pilotCopy.documents(notice.documentCount)}
        </p>
        {notice.facts.length ? (
          <ul className="space-y-1 text-sm text-fg">
            {notice.facts.map((fact) => <li key={fact}>{fact}</li>)}
          </ul>
        ) : null}
        <div className="pt-1"><NoticeActions intakeId={notice.intakeId} /></div>
      </div>
    </Card>
  );
}

function Project({ project, research }: { project: PilotProject; research: PilotResearch }) {
  return (
    <div className="space-y-8">
      <div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-xl font-semibold text-fg">{project.name}</h2>
          {project.jobReference ? (
            <span className="text-sm text-muted">{pilotCopy.project.job(project.jobReference)}</span>
          ) : null}
        </div>
        <p className="mt-1 text-sm text-muted">
          {[project.location, project.stage].filter(Boolean).join(" · ")}
        </p>
        {project.people.length || project.dates.length ? (
          <dl className="mt-4 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {project.people.map((person) => (
              <div key={person.role} className="flex gap-2">
                <dt className="text-muted">{person.role}</dt>
                <dd className="text-fg">{person.name}</dd>
              </div>
            ))}
            {project.dates.map((date) => (
              <div key={date.label} className="flex gap-2">
                <dt className="text-muted">{date.label}</dt>
                <dd className="text-fg">{date.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>

      {project.packages.length ? (
        <section aria-labelledby="packages">
          <h3 id="packages" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
            {pilotCopy.project.packages}
          </h3>
          <Card className="divide-y divide-divider">
            {project.packages.map((pkg) => (
              <div key={pkg.code} className="grid gap-2 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
                <div className="min-w-0">
                  <p className="font-medium text-fg">{pkg.label}</p>
                  {pkg.scope && pkg.scope.toLowerCase() !== pkg.label.toLowerCase() ? (
                    <p className="mt-0.5 text-sm text-muted">{pkg.scope}</p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                  {pkg.needByWeek !== null || pkg.needByDate ? (
                    <Badge tone="info">{pkg.needByWeek !== null ? pilotCopy.project.week(pkg.needByWeek)
                      : ""}{pkg.needByWeek !== null && pkg.needByDate ? " · " : ""}
                      {pkg.needByDate ? formatCalendarDate(pkg.needByDate) : ""}</Badge>
                  ) : null}
                  {pkg.readiness ? <Badge>{pilotCopy.project.readiness(pkg.readiness)}</Badge> : null}
                </div>
              </div>
            ))}
          </Card>
        </section>
      ) : null}

      {project.missing.length ? (
        <section aria-labelledby="missing">
          <h3 id="missing" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
            {pilotCopy.project.missing}
          </h3>
          <ul className="space-y-2 text-sm text-fg">
            {project.missing.map((item) => (
              <li key={item.text}>
                {item.text}
                {item.owedBy && item.due ? (
                  <span className="text-muted"> — {pilotCopy.project.owed(item.owedBy, item.due)}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* PR B: inquiries, replies, comparison, schedule change and follow-through live here. */}
      <Research research={research} />

      {project.documents.length ? (
        <section aria-labelledby="documents">
          <h3 id="documents" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
            {pilotCopy.project.documents}
          </h3>
          <ul className="space-y-1 text-sm text-muted">
            {project.documents.map((document) => (
              <li key={document.filename} className="break-words">
                <a href={`/artifacts/${document.artifactId}`} className="rounded-sm text-link hover:underline">
                  {document.filename}
                </a>
                {document.readable ? null : " · could not be read"}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function Research({ research }: { research: PilotResearch }) {
  return (
    <section aria-labelledby="research">
      <h3 id="research" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.project.research}
      </h3>
      {research.state === "running" || research.state === "idle" ? (
        <p className="text-sm text-muted">{pilotCopy.project.researchPending}</p>
      ) : research.notes.length === 0 ? (
        <p className="text-sm text-muted">{pilotCopy.project.researchNone}</p>
      ) : (
        <ul className="space-y-3 text-sm">
          {research.notes.map((note) => (
            <li key={`${note.packageCode ?? ""}:${note.finding}`}>
              <p className="text-fg">{note.finding}</p>
              <p className="mt-1 flex flex-wrap gap-x-3 text-muted">
                {note.citations.map((citation) => (
                  <a key={citation.url} href={citation.url} target="_blank" rel="noreferrer noopener"
                    className="rounded-sm text-link hover:underline">
                    {citation.title}
                    {citation.publishedOrUpdated ? `, ${formatCalendarDate(citation.publishedOrUpdated)}` : ""}
                  </a>
                ))}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
