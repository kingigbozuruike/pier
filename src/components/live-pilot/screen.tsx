import { getSessionProvider } from "@/server/auth/session";
import type { ReactNode } from "react";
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
 * The current decision comes first. The project and its records stay on the same page.
 * The incoming email body is never rendered.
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
  const project = view.kind === "project" ? view.project : null;
  return (
    <div className="mx-auto w-full max-w-6xl">
      <PilotWatcher trouble={view.mailboxTrouble} />
      <header className={project ? "mb-4" : "mb-6"}>
        <h1 className={project ? "text-xs font-semibold tracking-widest text-muted uppercase"
          : "text-3xl font-semibold tracking-tight text-fg sm:text-4xl"}>{pilotCopy.title}</h1>
      </header>
      {view.mailboxTrouble && view.kind !== "waiting" && view.kind !== "unavailable" ? (
        <div className="mb-4 max-w-2xl"><Message>{pilotCopy.mailboxUnreachable}</Message></div>
      ) : null}
      {project ? (
        <>
          {view.line ? <PendingMessage line={view.line} view={view} /> : null}
          <Project project={project} research={view.research} work={view.work} />
        </>
      ) : (
        <div className="max-w-2xl">
          {line ? (
            <Message active={view.kind === "reading" || (view.kind === "waiting" && !view.mailboxTrouble)}>
              {line}
            </Message>
          ) : null}
          {view.kind === "notice" && view.notice ? <Notice notice={view.notice} /> : null}
          {view.kind === "failed" || view.kind === "held" ? <PendingMessage line={view.kind} view={view} /> : null}
        </div>
      )}
    </div>
  );
}

function Message({ active, children }: { active?: boolean; children: ReactNode }) {
  return (
    <div className="card flex items-start gap-3 px-4 py-4 sm:px-6">
      <span aria-hidden="true" className={`mt-2 size-2 shrink-0 rounded-full ${active ? "bg-primary" : "bg-control"}`} />
      <div className="min-w-0 space-y-3 leading-relaxed wrap-anywhere text-fg">{children}</div>
    </div>
  );
}

/**
 * A newer message beside a project: one line, and the one retry when a retry is left. It never takes
 * the project off the screen, and it never asks for a decision the person does not owe it.
 */
function PendingMessage({ line, view }: { line: "reading" | "failed" | "held"; view: PilotView }) {
  if (line === "reading") return <Message active>{pilotCopy.reading}</Message>;
  if (line === "held" && view.held) {
    return <Message>{pilotCopy.held(view.held.sender)}</Message>;
  }
  if (!view.failure) return null;
  return (
    <Message>
      <p>{view.failure.message}</p>
      {view.failure.canRetry && view.failure.ref ? <RetryReading messageRef={view.failure.ref} /> : null}
    </Message>
  );
}

function Notice({ notice }: { notice: PilotNotice }) {
  return (
    <Card className="overflow-hidden">
      <div className="px-5 py-5 sm:px-7 sm:py-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h2 className="text-2xl font-semibold tracking-tight wrap-anywhere text-fg">{notice.projectName}</h2>
          {notice.jobReference ? (
            <span className="rounded-md bg-rail px-2.5 py-1 font-mono text-xs wrap-anywhere text-muted">
              {pilotCopy.project.job(notice.jobReference)}
            </span>
          ) : null}
        </div>
        <p className="mt-2 leading-relaxed wrap-anywhere text-muted">
          {pilotCopy.from(notice.from)}
          {notice.receivedAt ? ` · ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long",
            timeZone: "UTC" }).format(notice.receivedAt)}` : null}
          {" · "}{pilotCopy.documents(notice.documentCount)}
        </p>
      </div>
      {notice.facts.length ? (
        <ul className="list-disc space-y-2 border-t border-divider px-9 py-5 leading-relaxed wrap-anywhere marker:text-control sm:px-11">
          {notice.facts.map((fact, index) => <li key={`${index}:${fact}`}>{fact}</li>)}
        </ul>
      ) : null}
      <div className="border-t border-divider bg-canvas px-5 py-4 sm:px-7">
        <NoticeActions intakeId={notice.intakeId} />
      </div>
    </Card>
  );
}

function Project({ project, research, work }: { project: PilotProject; research: PilotResearch;
  work: PilotWork | null }) {
  const drafts = work?.inquiries.filter((inquiry) => inquiry.status === "prepared") ?? [];
  const openItems = work?.items.filter((item) => item.state === "open" && item.askedOn !== null) ?? [];
  const location = [project.location, project.stage].filter(Boolean).join(" · ");
  return (
    <div className="mt-6">
      <header className="border-b border-divider pb-6 sm:pb-7">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 className="text-3xl font-semibold tracking-tight wrap-anywhere text-fg sm:text-4xl">{project.name}</h2>
          {project.jobReference ? (
            <span className="rounded-md border border-divider bg-panel px-2.5 py-1 font-mono text-xs wrap-anywhere text-muted">
              {pilotCopy.project.job(project.jobReference)}
            </span>
          ) : null}
        </div>
        {location ? <p className="mt-2.5 max-w-3xl leading-relaxed text-muted">{location}</p> : null}
      </header>

      <div className="grid items-start gap-8 pt-6 lg:grid-cols-[minmax(0,2.15fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6 sm:space-y-7">
          {work ? <NeedsYou change={work.change} questions={work.questions.filter((question) =>
            question.id !== work.change?.followupId)} drafts={drafts} ask={work.preparedAsk} /> : null}
          {work?.schedule.length ? <Schedule lines={work.schedule} /> : null}
          {work?.answers.length ? <Answers packages={work.answers} /> : null}
          {work?.inquiries.length ? <InquiryLog inquiries={work.inquiries} drafts={drafts.length} /> : null}
          {openItems.length ? <OpenItems items={openItems} /> : null}
          {project.packages.length && !work?.schedule.length ? <Packages packages={project.packages} /> : null}
        </div>

        <aside aria-label="Project reference" className="min-w-0 space-y-4 lg:space-y-5">
          <ProjectDetails project={project} />
          {work ? <Records projectId={project.id} /> : null}
          {project.documents.length ? <Documents documents={project.documents} /> : null}
          {project.missing.length ? <Missing items={project.missing} /> : null}
          <Research research={research} />
        </aside>
      </div>
    </div>
  );
}

function SectionHeading({ id, children }: { id: string; children: ReactNode }) {
  return <h3 id={id} className="text-lg font-semibold tracking-tight text-fg">{children}</h3>;
}

function ReferenceCard({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="card min-w-0">
      <h3 id={id} className="border-b border-divider px-4 py-3.5 font-semibold text-fg sm:px-5">{title}</h3>
      {children}
    </section>
  );
}

function ProjectDetails({ project }: { project: PilotProject }) {
  if (!project.people.length && !project.dates.length) return null;
  return (
    <ReferenceCard id="project-details" title={pilotCopy.project.details}>
      <dl className="space-y-3.5 px-4 py-4 sm:px-5">
        {project.people.map((person, index) => (
          <div key={`${index}:${person.role}`}>
            <dt className="text-xs font-medium text-muted">{person.role}</dt>
            <dd className="mt-0.5 wrap-anywhere text-fg">{person.name}</dd>
          </div>
        ))}
        {project.dates.map((date, index) => (
          <div key={`${index}:${date.label}`}>
            <dt className="text-xs font-medium text-muted">{date.label}</dt>
            <dd className="mt-0.5 wrap-anywhere text-fg">{date.value}</dd>
          </div>
        ))}
      </dl>
    </ReferenceCard>
  );
}

function Packages({ packages }: { packages: PilotProject["packages"] }) {
  return (
    <section aria-labelledby="packages" className="space-y-3">
      <SectionHeading id="packages">{pilotCopy.project.packages}</SectionHeading>
      <ul className="card divide-y divide-divider">
        {packages.map((pkg, index) => (
          <li key={`${index}:${pkg.code}`} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-4 py-3.5 sm:px-5">
            <div className="min-w-0">
              <p className="font-medium wrap-anywhere text-fg">{pkg.label}</p>
              {pkg.scope && pkg.scope.toLowerCase() !== pkg.label.toLowerCase() ? (
                <p className="mt-0.5 wrap-anywhere text-muted">{pkg.scope}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pkg.needByWeek !== null || pkg.needByDate ? (
                <Badge tone="info">{pkg.needByWeek !== null ? pilotCopy.project.week(pkg.needByWeek)
                  : ""}{pkg.needByWeek !== null && pkg.needByDate ? " · " : ""}
                  {pkg.needByDate ? formatCalendarDate(pkg.needByDate) : ""}</Badge>
              ) : null}
              {pkg.readiness ? <Badge>{pilotCopy.project.readiness(pkg.readiness)}</Badge> : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Missing({ items }: { items: PilotProject["missing"] }) {
  return (
    <ReferenceCard id="missing" title={pilotCopy.project.missing}>
      <ul className="divide-y divide-divider">
        {items.map((item, index) => (
          <li key={`${index}:${item.text}`} className="px-4 py-3 leading-relaxed wrap-anywhere text-fg sm:px-5">
            {item.text}
            {item.owedBy && item.due ? (
              <span className="text-muted"> — {pilotCopy.project.owed(item.owedBy, item.due)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </ReferenceCard>
  );
}

function Documents({ documents }: { documents: PilotProject["documents"] }) {
  return (
    <ReferenceCard id="documents" title={pilotCopy.project.documents}>
      <ul className="divide-y divide-divider">
        {documents.map((document, index) => (
          <li key={`${index}:${document.filename}`}>
            <a href={`/artifacts/${document.artifactId}`}
              className="flex min-h-11 items-start justify-between gap-3 rounded-sm px-4 py-3 text-link hover:bg-hover hover:underline sm:px-5">
              <span className="min-w-0 wrap-anywhere">{document.filename}
                {document.readable ? null : <span className="text-muted"> · could not be read</span>}
              </span>
              <span aria-hidden="true" className="shrink-0">↓</span>
            </a>
          </li>
        ))}
      </ul>
    </ReferenceCard>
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
    return <Message>{pilotCopy.work.nothingNeedsYou}</Message>;
  }
  if (change) {
    return (
      <section aria-labelledby="needs-you" className="space-y-3">
        <SectionHeading id="needs-you">{pilotCopy.work.needsYou}</SectionHeading>
        <Card className="overflow-hidden">
          <div className="border-b border-divider bg-(--pier-current) px-4 py-4 text-fg sm:px-6">
            <h4 className="text-lg font-semibold tracking-tight wrap-anywhere">
              {pilotCopy.work.changeHeading(change.label, change.toWeek)}
            </h4>
          </div>
          <div className="space-y-5 px-4 py-5 sm:px-6">
            <dl className="grid gap-x-6 gap-y-4 leading-relaxed wrap-anywhere sm:grid-cols-2">
              {[
                [pilotCopy.work.whatChanged, change.whatChanged],
                [pilotCopy.work.whatItMeans, change.means],
                [pilotCopy.work.whatIsUnknown, change.unknown],
                [pilotCopy.work.recommendation, change.recommends],
              ].map(([label, text]) => (
                <div key={label}>
                  <dt className="font-semibold text-fg">{label}</dt>
                  <dd className="mt-0.5 text-muted">{text}</dd>
                </div>
              ))}
            </dl>
            <QuestionBody body={change.question} />
            <ApproveQuestion followupId={change.followupId} />
          </div>
        </Card>
      </section>
    );
  }
  return (
    <section aria-labelledby="needs-you" className="space-y-3">
      <SectionHeading id="needs-you">{pilotCopy.work.needsYou}</SectionHeading>
      {questions.map((question) => <PreparedQuestion key={question.id} question={question} />)}
      {ask ? <SharedAsk ask={ask} count={drafts.length} /> : null}
      {drafts.length ? (
        <div className="grid items-start gap-3 sm:grid-cols-2">
          {drafts.map((inquiry) => <PreparedInquiry key={inquiry.id} inquiry={inquiry} shared={ask} />)}
        </div>
      ) : null}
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
        <QuestionBody body={question.bodyText} />
        <ApproveQuestion followupId={question.id} />
      </div>
    </Card>
  );
}

function QuestionBody({ body }: { body: string }) {
  return (
    <div className="rounded-lg border border-divider bg-canvas px-4 py-3">
      <p className="mb-2 font-semibold text-fg">{pilotCopy.work.question}</p>
      <p className="leading-relaxed wrap-anywhere whitespace-pre-line text-muted">{body}</p>
    </div>
  );
}

/**
 * The ask every prepared inquiry makes, said once. A person approving four cards reads the questions and
 * the documents once instead of four times, and a card that departs from them says so on its own face.
 */
function SharedAsk({ ask, count }: { ask: PilotAsk; count: number }) {
  return (
    <div className="space-y-1 rounded-lg border border-divider bg-rail px-4 py-3 leading-relaxed wrap-anywhere">
      <p className="text-fg">{pilotCopy.work.eachInquiryAsks(ask.asks)}</p>
      <p className="text-muted">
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
    <Card className="min-w-0">
      <div className="space-y-1 border-b border-divider px-4 py-3.5 wrap-anywhere">
        <h4 className="font-semibold text-fg">{inquiry.company}</h4>
        <p className="text-sm text-muted">{inquiry.label}</p>
        {own.length ? <p className="text-sm leading-relaxed text-fg">{own.join(" · ")}</p> : null}
      </div>
      <div className="px-4 py-3.5">
        <InquiryActions inquiryId={inquiry.id} bodyText={inquiry.bodyText} />
      </div>
    </Card>
  );
}

/** The register: what each package needs, the lead time the trade gave, and the week it lands in. */
function Schedule({ lines }: { lines: PilotScheduleLine[] }) {
  return (
    <section aria-labelledby="schedule" className="space-y-3">
      <SectionHeading id="schedule">{pilotCopy.work.schedule}</SectionHeading>
      <ul className="card divide-y divide-divider">
        {lines.map((line) => (
          <li key={line.packageCode}
            className="grid justify-items-start gap-2 px-4 py-3.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,auto)] sm:items-start sm:gap-4 sm:px-5 [&>span]:max-w-full [&>span]:rounded-md [&>span]:whitespace-normal">
            <div className="min-w-0">
              <p className="font-medium wrap-anywhere text-fg">{line.label}</p>
              <p className="mt-0.5 leading-relaxed wrap-anywhere text-muted">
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
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What each trade answered, side by side only where the answers are like for like. */
function Answers({ packages }: { packages: PilotPackageAnswers[] }) {
  return (
    <section aria-labelledby="answers" className="space-y-3">
      <SectionHeading id="answers">{pilotCopy.work.answers}</SectionHeading>
      <div className="space-y-4">
        {packages.map((pkg) => (
          <Card key={pkg.packageCode} className="overflow-hidden">
            <div className="border-b border-divider bg-rail px-4 py-3.5 wrap-anywhere sm:px-5">
              <h4 className="font-semibold text-fg">{pkg.label}</h4>
              <p className="mt-1 leading-relaxed text-muted">{pkg.comparisonNote}</p>
            </div>
            <ul className="divide-y divide-divider">
              {pkg.offers.map((offer) => (
                <li key={offer.inquiryId} className="space-y-1 px-4 py-3.5 leading-relaxed wrap-anywhere sm:px-5">
                  {offer.declined ? (
                    <>
                      <p className="font-medium text-fg">{pilotCopy.work.declined(offer.company)}</p>
                      <p className="text-muted">{pilotCopy.work.declinedReason(offer.declined.reason)}</p>
                    </>
                  ) : (
                    <>
                      <p className="font-medium text-fg">{pilotCopy.work.offer(offer.company, offer.leadWeeks, offer.previousWeeks)}</p>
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
    <section aria-labelledby="inquiries" className="space-y-3">
      <SectionHeading id="inquiries">{pilotCopy.work.inquiries}</SectionHeading>
      <ul className="card divide-y divide-divider">
        {sent.map((inquiry) => (
          <li key={inquiry.id} className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-4 py-3.5 wrap-anywhere text-muted sm:px-5">
            <span className="font-medium text-fg">{inquiry.company}</span>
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
    <section aria-labelledby="open-items" className="space-y-3">
      <SectionHeading id="open-items">{pilotCopy.work.followThrough}</SectionHeading>
      <ul className="card divide-y divide-divider">
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap justify-between gap-x-3 gap-y-1 px-4 py-3.5 wrap-anywhere sm:px-5">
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
    <ReferenceCard id="records" title={pilotCopy.work.records}>
      <ul className="divide-y divide-divider">
        <li>
          <a className="flex min-h-11 items-center justify-between gap-3 rounded-sm px-4 py-2 text-link hover:bg-hover hover:underline sm:px-5"
            href={`/projects/${projectId}/gc/register`}>
            {pilotCopy.work.exportRegister}
            <span aria-hidden="true">↓</span>
          </a>
        </li>
        <li>
          <a className="flex min-h-11 items-center justify-between gap-3 rounded-sm px-4 py-2 text-link hover:bg-hover hover:underline sm:px-5"
            href={`/projects/${projectId}/gc/history`}>
            {pilotCopy.work.history}
            <span aria-hidden="true">→</span>
          </a>
        </li>
      </ul>
    </ReferenceCard>
  );
}

function Research({ research }: { research: PilotResearch }) {
  return (
    <ReferenceCard id="research" title={pilotCopy.project.research}>
      {research.state === "running" || research.state === "idle" ? (
        <p className="px-4 py-3.5 leading-relaxed text-muted sm:px-5">{pilotCopy.project.researchPending}</p>
      ) : research.notes.length === 0 ? (
        <p className="px-4 py-3.5 leading-relaxed text-muted sm:px-5">{pilotCopy.project.researchNone}</p>
      ) : (
        <ul className="divide-y divide-divider">
          {research.notes.map((note, index) => (
            <li key={`${index}:${note.packageCode ?? ""}:${note.finding}`}
              className="px-4 py-3.5 leading-relaxed wrap-anywhere sm:px-5">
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
    </ReferenceCard>
  );
}
