import { getSessionProvider } from "@/server/auth/session";
import { formatCalendarDate, pilotCopy } from "@/server/live-pilot/copy";
import { loadPilotView, pilotContext, requirePilotOperator } from "@/server/live-pilot/screen";
import type { PilotNotice, PilotProject, PilotResearch, PilotView } from "@/server/live-pilot/brief";
import type { PilotAsk, PilotChange, PilotInquiryCard, PilotItem, PilotPackageAnswers, PilotQuestion,
  PilotScheduleLine, PilotWork } from "@/server/live-pilot/register";
import { Badge, Card } from "@/components/ui";
import { InquiryActions, NoticeActions, RetryReading, ApproveQuestion } from "./actions";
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
  const line = view.kind === "waiting" ? (view.mailboxTrouble ? pilotCopy.mailboxUnreachable : pilotCopy.watching)
    : view.kind === "reading" ? pilotCopy.reading
      : view.kind === "unavailable" ? view.unavailable
        : null;
  return (
    <div className="mx-auto w-full max-w-3xl">
      <PilotWatcher trouble={view.mailboxTrouble} />
      <header className="mb-8">
        <h1 className="text-xl font-semibold text-fg">{pilotCopy.title}</h1>
        {line ? <p className="mt-3 text-lg text-fg">{line}</p> : null}
      </header>
      {view.mailboxTrouble && view.kind !== "waiting" && view.kind !== "unavailable" ? (
        <p className="mb-6 text-sm text-fg">{pilotCopy.mailboxUnreachable}</p>
      ) : null}
      {view.kind === "notice" && view.notice ? <Notice notice={view.notice} /> : null}
      {view.kind === "project" && view.line ? (
        <PendingMessage line={view.line} view={view} />
      ) : null}
      {view.kind === "project" && view.project
        ? <Project project={view.project} research={view.research} work={view.work} /> : null}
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
            {notice.facts.map((fact, index) => <li key={`${index}:${fact}`}>{fact}</li>)}
          </ul>
        ) : null}
        <div className="pt-1"><NoticeActions intakeId={notice.intakeId} /></div>
      </div>
    </Card>
  );
}

function Project({ project, research, work }: { project: PilotProject; research: PilotResearch;
  work: PilotWork | null }) {
  const drafts = work?.inquiries.filter((inquiry) => inquiry.status === "prepared") ?? [];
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
            {project.people.map((person, index) => (
              <div key={`${index}:${person.role}`} className="flex gap-2">
                <dt className="text-muted">{person.role}</dt>
                <dd className="text-fg">{person.name}</dd>
              </div>
            ))}
            {project.dates.map((date, index) => (
              <div key={`${index}:${date.label}`} className="flex gap-2">
                <dt className="text-muted">{date.label}</dt>
                <dd className="text-fg">{date.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>

      {work ? <NeedsYou change={work.change} questions={work.questions.filter((question) =>
        question.id !== work.change?.followupId)} drafts={drafts} ask={work.preparedAsk} /> : null}
      {work && work.schedule.length ? <Schedule lines={work.schedule} /> : null}
      {work && work.answers.length ? <Answers packages={work.answers} /> : null}
      {work && work.inquiries.length ? <InquiryLog inquiries={work.inquiries} drafts={drafts.length} /> : null}
      {work && work.items.some((item) => item.state === "open" && item.askedOn !== null)
        ? <OpenItems items={work.items.filter((item) => item.state === "open" && item.askedOn !== null)} /> : null}
      {work ? <Records projectId={project.id} /> : null}

      {/* The schedule is the register once a trade has answered; before that the packages are the list. */}
      {project.packages.length && !work?.schedule.length ? (
        <section aria-labelledby="packages">
          <h3 id="packages" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
            {pilotCopy.project.packages}
          </h3>
          <Card className="divide-y divide-divider">
            {project.packages.map((pkg, index) => (
              <div key={`${index}:${pkg.code}`} className="grid gap-2 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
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
            {project.missing.map((item, index) => (
              <li key={`${index}:${item.text}`}>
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
            {project.documents.map((document, index) => (
              <li key={`${index}:${document.filename}`} className="break-words">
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

/**
 * The one thing that needs a person, first on the screen: the change that moved the schedule with the
 * question that settles it, or else the inquiries Pier prepared and nothing else. When neither is
 * waiting, the screen says so in one line rather than leaving a gap.
 */
function NeedsYou({ change, questions, drafts, ask }: { change: PilotChange | null; questions: PilotQuestion[];
  drafts: PilotInquiryCard[]; ask: PilotAsk | null }) {
  if (!change && !questions.length && !drafts.length) {
    return <p className="text-sm text-muted">{pilotCopy.work.nothingNeedsYou}</p>;
  }
  if (change) {
    return (
      <section aria-labelledby="needs-you">
        <h3 id="needs-you" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
          {pilotCopy.work.needsYou}
        </h3>
        <Card className="overflow-hidden">
          <div className="space-y-4 px-5 py-5 sm:px-6">
            <h4 className="text-lg font-semibold text-fg">{pilotCopy.work.changeHeading(change.label, change.toWeek)}</h4>
            <dl className="space-y-3 text-sm">
              <div><dt className="text-muted">{pilotCopy.work.whatChanged}</dt><dd className="text-fg">{change.whatChanged}</dd></div>
              <div><dt className="text-muted">{pilotCopy.work.whatItMeans}</dt><dd className="text-fg">{change.means}</dd></div>
              <div><dt className="text-muted">{pilotCopy.work.whatIsUnknown}</dt><dd className="text-fg">{change.unknown}</dd></div>
              <div><dt className="text-muted">{pilotCopy.work.recommendation}</dt><dd className="text-fg">{change.recommends}</dd></div>
            </dl>
            <div className="rounded-md border border-divider bg-surface p-3">
              <p className="mb-1 text-sm font-medium text-fg">{pilotCopy.work.question}</p>
              <p className="whitespace-pre-line text-sm text-muted">{change.question}</p>
            </div>
            <ApproveQuestion followupId={change.followupId} />
          </div>
        </Card>
      </section>
    );
  }
  return (
    <section aria-labelledby="needs-you">
      <h3 id="needs-you" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.work.needsYou}
      </h3>
      <div className="space-y-3">
        {questions.map((question) => <PreparedQuestion key={question.id} question={question} />)}
        {ask ? <SharedAsk ask={ask} count={drafts.length} /> : null}
        {drafts.map((inquiry) => <PreparedInquiry key={inquiry.id} inquiry={inquiry} shared={ask} />)}
      </div>
    </section>
  );
}

/** One prepared question: what Pier would ask, and the one action that sends it. */
function PreparedQuestion({ question }: { question: PilotQuestion }) {
  return (
    <Card className="overflow-hidden">
      <div className="space-y-3 px-5 py-4 sm:px-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h4 className="font-semibold text-fg">{question.who}</h4>
          <span className="text-sm text-muted">{question.label}</span>
        </div>
        <div className="rounded-md border border-divider bg-surface p-3">
          <p className="mb-1 text-sm font-medium text-fg">{pilotCopy.work.question}</p>
          <p className="whitespace-pre-line text-sm text-muted">{question.bodyText}</p>
        </div>
        <ApproveQuestion followupId={question.id} />
      </div>
    </Card>
  );
}

/**
 * The ask every prepared inquiry makes, said once. A person approving four cards reads the questions and
 * the documents once instead of four times, and a card that departs from them says so on its own face.
 */
function SharedAsk({ ask, count }: { ask: PilotAsk; count: number }) {
  return (
    <div className="space-y-1 px-1">
      <p className="text-sm text-muted">{pilotCopy.work.eachInquiryAsks(ask.asks)}</p>
      <p className="text-sm text-muted">
        {[`${count} ${count === 1 ? "inquiry" : "inquiries"}`,
          ask.returnBy ? pilotCopy.work.returnBy(ask.returnBy) : null,
          ask.attachments.length ? pilotCopy.work.withDocuments(ask.attachments) : null]
          .filter(Boolean).join(" · ")}
      </p>
    </div>
  );
}

const sameList = (left: string[], right: string[]) =>
  left.length === right.length && left.every((item, index) => item === right[index]);

/** One prepared inquiry: who it is for, what it asks, when it asks for an answer, and the three actions. */
function PreparedInquiry({ inquiry, shared }: { inquiry: PilotInquiryCard; shared: PilotAsk | null }) {
  // Only the parts that differ from the shared ask are repeated on the card.
  const asks = shared && sameList(shared.asks, inquiry.asked) ? [] : [pilotCopy.work.asks(inquiry.asked)];
  const own = [
    ...asks,
    ...(shared?.returnBy === inquiry.returnBy || !inquiry.returnBy ? [] : [pilotCopy.work.returnBy(inquiry.returnBy)]),
    ...(shared && sameList(shared.attachments, inquiry.attachments)
      ? [] : inquiry.attachments.length ? [pilotCopy.work.withDocuments(inquiry.attachments)] : []),
  ];
  return (
    <Card className="overflow-hidden">
      <div className="space-y-3 px-5 py-4 sm:px-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h4 className="font-semibold text-fg">{inquiry.company}</h4>
          <span className="text-sm text-muted">{inquiry.label}</span>
        </div>
        {own.length ? <p className="text-sm text-fg">{own.join(" · ")}</p> : null}
        <InquiryActions inquiryId={inquiry.id} bodyText={inquiry.bodyText} />
      </div>
    </Card>
  );
}

/** The register: what each package needs, the lead time the trade gave, and the week it lands in. */
function Schedule({ lines }: { lines: PilotScheduleLine[] }) {
  return (
    <section aria-labelledby="schedule">
      <h3 id="schedule" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.work.schedule}
      </h3>
      <Card className="divide-y divide-divider">
        {lines.map((line) => (
          <div key={line.packageCode} className="grid gap-1 px-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-baseline">
            <div className="min-w-0">
              <p className="font-medium text-fg">{line.label}</p>
              <p className="mt-0.5 text-sm text-muted">
                {[line.needByWeek !== null ? pilotCopy.work.needed(line.needByWeek) : null,
                  line.leadWeeks !== null ? pilotCopy.work.lead(line.leadWeeks, line.company) : line.note,
                  line.conditional ? pilotCopy.work.notConfirmed : null]
                  .filter(Boolean).join(" · ")}
              </p>
            </div>
            {line.state === "forecast" && line.week !== null ? (
              <Badge tone={line.exposureWeeks && line.exposureWeeks > 0 ? "danger" : "success"}>
                {line.exposureWeeks && line.exposureWeeks > 0
                  ? pilotCopy.work.late(line.week, line.exposureWeeks, line.needByWeek ?? 0)
                  : pilotCopy.work.onTime(line.week)}
              </Badge>
            ) : (
              <Badge>{line.state === "declined" ? pilotCopy.work.declinedBadge
                : line.state === "dependency" ? pilotCopy.work.waitsOnAPackage
                  : line.leadWeeks !== null ? pilotCopy.work.noWeekYetBadge : pilotCopy.work.waitingForLead}</Badge>
            )}
          </div>
        ))}
      </Card>
    </section>
  );
}

/** What each trade answered, side by side only where the answers are like for like. */
function Answers({ packages }: { packages: PilotPackageAnswers[] }) {
  return (
    <section aria-labelledby="answers">
      <h3 id="answers" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.work.answers}
      </h3>
      <div className="space-y-4">
        {packages.map((pkg) => (
          <Card key={pkg.packageCode} className="overflow-hidden">
            <div className="space-y-3 px-5 py-4 sm:px-6">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="font-semibold text-fg">{pkg.label}</h4>
                <span className="text-sm text-muted">{pkg.comparisonNote}</span>
              </div>
              <ul className="space-y-2">
                {pkg.offers.map((offer) => (
                  <li key={offer.inquiryId} className="text-sm">
                    {offer.declined ? (
                      <>
                        <p className="text-fg">{pilotCopy.work.declined(offer.company)}</p>
                        <p className="text-muted">{pilotCopy.work.declinedReason(offer.declined.reason)}</p>
                      </>
                    ) : (
                      <>
                        <p className="text-fg">{pilotCopy.work.offer(offer.company, offer.leadWeeks, offer.previousWeeks)}</p>
                        {offer.condition ? <p className="text-muted">{pilotCopy.work.condition(offer.condition)}</p> : null}
                        {offer.price ? (
                          <p className="text-muted">{pilotCopy.work.price(offer.price.amount, offer.price.currency, offer.price.basis, offer.price.previous)}</p>
                        ) : null}
                        {offer.price?.condition ? <p className="text-muted">{pilotCopy.work.priceCondition(offer.price.condition)}</p> : null}
                        {offer.basis ? <p className="text-muted">{pilotCopy.work.basis(offer.basis)}</p> : null}
                        <p className="text-muted">
                          {[pilotCopy.work.certainty(offer.certainty), offer.exclusions ? pilotCopy.work.exclusions(offer.exclusions) : null]
                            .filter(Boolean).join(" · ")}
                        </p>
                        {offer.laterExclusions ? <p className="text-muted">{pilotCopy.work.laterExclusions(offer.laterExclusions)}</p> : null}
                        {offer.gaps.length ? <p className="text-muted">{pilotCopy.work.gaps(offer.gaps)}</p> : null}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          </Card>
        ))}
      </div>
    </section>
  );
}

/** The inquiries themselves, finished ones collapsed to one line each so the screen stays short. */
function InquiryLog({ inquiries, drafts }: { inquiries: PilotInquiryCard[]; drafts: number }) {
  const sent = inquiries.filter((inquiry) => inquiry.status !== "prepared");
  if (!sent.length && drafts) return null;
  return (
    <section aria-labelledby="inquiries">
      <h3 id="inquiries" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.work.inquiries}
      </h3>
      <ul className="space-y-1 text-sm">
        {sent.map((inquiry) => (
          <li key={inquiry.id} className="flex flex-wrap justify-between gap-2 text-muted">
            <span className="text-fg">{inquiry.company}</span>
            <span>
              {[inquiry.label,
                inquiry.status === "answered" ? pilotCopy.work.answered
                  : inquiry.status === "unclear" ? pilotCopy.work.unclear
                    : inquiry.status === "sent" ? null : pilotCopy.work.prepared,
                inquiry.replyArrivedOn ? pilotCopy.work.replyArrived : null,
                inquiry.sentOn ? pilotCopy.work.sentOn(inquiry.sentOn)
                  : inquiry.status === "sent" ? pilotCopy.work.sent : null].filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What is still waiting on an answer. An item closes when the trade answers it, not when it was sent. */
function OpenItems({ items }: { items: PilotItem[] }) {
  return (
    <section aria-labelledby="open-items">
      <h3 id="open-items" className="mb-3 text-sm font-semibold tracking-wide text-muted uppercase">
        {pilotCopy.work.followThrough}
      </h3>
      <ul className="space-y-1 text-sm">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap justify-between gap-2">
            <span className="text-fg">{item.text}</span>
            <span className="text-muted">
              {item.state === "answered" ? pilotCopy.work.itemAnswered(item.answeredOn)
                : item.replyArrivedOn ? pilotCopy.work.replyArrived : pilotCopy.work.itemOpen}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The two records a person keeps: the register as a file, and what was asked and answered. */
function Records({ projectId }: { projectId: string }) {
  return (
    <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      <a className="rounded-sm text-link hover:underline" href={`/projects/${projectId}/gc/register`}>
        {pilotCopy.work.exportRegister}
      </a>
      <a className="rounded-sm text-link hover:underline" href={`/projects/${projectId}/gc/history`}>
        {pilotCopy.work.history}
      </a>
    </p>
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
          {research.notes.map((note, index) => (
            <li key={`${index}:${note.packageCode ?? ""}:${note.finding}`}>
              <p className="text-fg">{note.finding}</p>
              <p className="mt-1 flex flex-wrap gap-x-3 text-muted">
                {[...new Map(note.citations.map((citation) => [citation.url, citation])).values()].map((citation) => (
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
