import { ArrowLeft, Ban, CircleCheck, Clock, FileText, Link2, ShieldAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { IntakeActions } from "@/components/gc-intake/decision";
import { IntakeAnnouncement, IntakeHeading } from "@/components/gc-intake/focus";
import { Badge, Callout, Card, CardHeader, EmptyState, formatDateTime, type Tone } from "@/components/ui";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { isPackageCode, normalizeIdentity, type ProjectCandidate, type ProvisionalFact, type SourcePointer } from "@/server/gc-intake/proposal";
import { packageLabel } from "@/server/gc-intake/workspace-summary";
import { getIntakeWorkspace, intakeStatus, isResolved, listIntakeInbox, type InboxItem, type InboxStatus } from "@/server/gc-intake/review-workspace";
import type { IntakeReview } from "@/server/gc-intake/service";
import { nativeNotFound } from "@/server/not-found";
import { listProjects } from "@/server/projects/service";
import { decideIntakeAction } from "./actions";

const INBOX = "/gc-intake";
const titleClass = "break-words text-2xl font-semibold tracking-tight text-fg";
const fieldLabels = { name: "Project name", jobReference: "Job reference" };


function Status({ status }: { status: InboxStatus }) {
  const Icon = status === "Quarantined" ? ShieldAlert : status === "Rejected" ? Ban
    : isResolved(status) ? CircleCheck : status === "Proposed link" ? Link2 : Clock;
  return <Badge tone={status === "Quarantined" ? "warning" : status === "Rejected" ? "neutral" : isResolved(status) ? "success" : "info"}>
    <Icon aria-hidden="true" className="mr-1 size-3" />{status}
  </Badge>;
}

const priority = (status: InboxStatus) => status === "Quarantined" ? 0 : status === "Proposed new" ? 2 : 1;

export async function IntakePage({ selected, recorded = false, focusInbox = false }: {
  selected?: string; recorded?: boolean; focusInbox?: boolean;
}) {
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  const load = async () => {
    const items = await listIntakeInbox(actor);
    const id = selected ?? (focusInbox ? undefined :
      (items.filter((item) => !isResolved(item.status)).sort((a, b) => priority(a.status) - priority(b.status))[0] ?? items[0])?.id);
    const detail = id ? await getIntakeWorkspace(actor, id) : null;
    const refreshed = detail ? items.map((item) => item.id === id
      ? { ...item, status: intakeStatus(detail.review) } : item) : items;
    const needs = refreshed.filter((item) => !isResolved(item.status)).sort((a, b) => priority(a.status) - priority(b.status));
    const resolved = refreshed.filter((item) => isResolved(item.status));
    const projects = detail ? await listProjects(actor) : [];
    return { needs, resolved, detail, projects };
  };
  const { needs, resolved, detail, projects } = await load().catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    throw error;
  });
  const activeId = detail?.review.id;
  const status = detail ? intakeStatus(detail.review) : null;
  const headingIsDetail = !!detail && !!status;
  const itemCount = needs.length + resolved.length;
  return (
    <div className={`grid min-w-0 gap-5 ${headingIsDetail ? "min-[1200px]:grid-cols-[272px_minmax(0,1fr)]" : ""}`}>
      <section aria-labelledby="intake-inbox" className={`min-w-0 ${selected ? "hidden min-[1200px]:block" : ""}`}>
        {headingIsDetail ? (
          <>
            {!selected ? <h1 className={`${titleClass} min-[1200px]:hidden`}>Intake review</h1> : null}
            <IntakeHeading id="intake-inbox" as="h2" focus={false} className="text-lg font-semibold">Inbox</IntakeHeading>
          </>
        ) : <IntakeHeading id="intake-inbox" as="h1" focus={focusInbox} className={titleClass}>Intake review</IntakeHeading>}
        <p className="mb-4 text-sm text-muted">{needs.length} need you · {resolved.length} resolved</p>
        {itemCount ? (
          <div className="space-y-4">
            <InboxGroup title="Needs you" items={needs} current={activeId} explicitlySelected={!!selected} />
            <InboxGroup title="Resolved" items={resolved} current={activeId} explicitlySelected={!!selected} />
          </div>
        ) : <Card><EmptyState title="No inbound project emails waiting">
          Forward a project message to the intake mailbox, or connect the mailbox, and it appears here with its
          attachments and proposal for the create, link or reject decision.
        </EmptyState></Card>}
      </section>
      {detail && status ? (
        <div className={`min-w-0 ${selected ? "" : "hidden min-[1200px]:block"}`}>
          <Link href={`${INBOX}?inbox=1`} className="btn btn-secondary mb-4 min-[1200px]:hidden">
            <ArrowLeft aria-hidden="true" className="size-4" /> Back to inbox
          </Link>
          <IntakeDetail detail={detail} status={status} projects={projects} focus={!!selected} recorded={recorded} />
        </div>
      ) : null}
    </div>
  );
}

function InboxGroup({ title, items, current, explicitlySelected }: {
  title: string; items: InboxItem[]; current?: string; explicitlySelected: boolean;
}) {
  if (!items.length) return null;
  return (
    <div>
      <h3 className="mb-2 text-xs font-semibold text-muted">{title} ({items.length})</h3>
      <ul className="space-y-2">
        {items.map((item) => {
          const active = item.id === current;
          return <li key={item.id}>
            <Link href={`${INBOX}/${item.id}`} prefetch={false}
              aria-current={active && explicitlySelected ? "page" : undefined}
              className={`block min-h-11 rounded-lg border border-divider bg-panel px-3 py-2 hover:bg-hover ${active ? "min-[1200px]:border-control min-[1200px]:bg-(--pier-current)" : ""}`}>
              <Status status={item.status} />
              <span className="mt-1 block truncate font-semibold">{item.subject}</span>
              <span className="block truncate text-xs text-muted">{item.senderAddress}</span>
              <time className="block text-xs text-muted" dateTime={item.receivedAt.toISOString()}>{formatDateTime(item.receivedAt)}</time>
            </Link>
          </li>;
        })}
      </ul>
    </div>
  );
}

type Detail = Awaited<ReturnType<typeof getIntakeWorkspace>>;
type Projects = Awaited<ReturnType<typeof listProjects>>;

function IntakeDetail({ detail, status, projects, focus, recorded }: {
  detail: Detail; status: InboxStatus; projects: Projects; focus: boolean; recorded: boolean;
}) {
  const { review, email, predecessor } = detail;
  const { match, identity, packages } = review.proposal;
  const { decision, revision } = review;
  const isRevision = revision.priorProviderEnvelopeId !== null;
  const attachments = review.sources.filter((source) => source.role !== "email");
  const matchCandidates = match.state === "proposed_link" ? [match.candidate] : match.state === "ambiguous" ? match.candidates : [];
  const expectedProject = predecessor?.decision?.projectId;
  const linkProjects = revision.issue ? [] : predecessor ? projects.filter((project) => project.id === expectedProject) : projects;
  const candidates = revision.issue ? [] : predecessor
    ? matchCandidates.filter((candidate) => candidate.id === expectedProject) : matchCandidates;
  const defaultProjectId = predecessor ? linkProjects[0]?.id : match.state === "proposed_link" ? match.candidate.id : undefined;
  const decisionProject = projects.find((project) => project.id === decision?.projectId);
  const fields: ProvisionalFact<string | number>[] = [
    identity.name, identity.jobReference, ...packages.flatMap((item) => [item.scope, item.needByWeek, item.dependsOn, item.drawingSpec]),
  ];
  const counts = { found: 0, missing: 0, unreadable: 0, conflicting: 0 };
  for (const field of fields) counts[field.state]++;
  const open = (["missing", "unreadable", "conflicting"] as const).filter((key) => counts[key]).map((key) => `${counts[key]} ${key}`);
  const unresolved = open.length
    ? `${open.length > 1 ? `${open.slice(0, -1).join(", ")} and ${open.at(-1)}` : open[0]} field${fields.length - counts.found === 1 ? "" : "s"} stay unresolved.`
    : "Every field was found in the source.";
  const note = revision.issue === "sender_mismatch" ? "The fixture sender does not match the predecessor. This message cannot be linked."
    : revision.issue === "revision_conflict" ? "This revision conflicts with the received source lineage. It cannot be linked."
    : revision.issue === "unmatched_revision" ? "No predecessor link. This message cannot be linked."
    : null;
  const showReceipt = recorded && !!decision;
  return (
    <article className="space-y-4">
      <header className="min-w-0">
        <p className="mb-1 text-xs text-muted">Intake · Local fixture · Received {formatDateTime(review.receivedAt)}</p>
        <IntakeHeading as="h1" focus={focus && !showReceipt} className={titleClass}>{email.subject}</IntakeHeading>
        <div className="mt-2 flex flex-wrap gap-2"><Status status={status} /><Badge>{attachments.length} attachments</Badge></div>
      </header>
      {decision ? (
        <section aria-labelledby="decision-outcome" className="rounded-lg bg-success-fill p-4 text-success">
          <IntakeHeading id="decision-outcome" as="h2" focus={showReceipt} className="text-base font-semibold">
            {decision.kind === "reject" ? "Message rejected" : decision.kind === "link" ? "Project link recorded" : "Project created"}
          </IntakeHeading>
          <p className="mt-1">
            {decisionProject ? `${decisionProject.name} · ` : ""}{decision.decidedByName} · {formatDateTime(decision.decidedAt)}. This choice is final.
          </p>
          <p className="mt-1 break-words">Reason: {decision.reason}</p>
          <p className="mt-1">{decision.kind === "reject" ? "No project was created or linked. Original evidence is retained."
            : `${unresolved} No facts were confirmed and no inquiry was authorized.`}</p>
          <p className="mt-1">Proposal digest: <code className="text-xs">{review.proposalSha256.slice(0, 8)}…{review.proposalSha256.slice(-8)}</code>
            {" "}<a href="#intake-audit" className="inline-flex min-h-8 items-center underline underline-offset-2 pointer-coarse:min-h-11">Full digest in audit trail</a>
          </p>
        </section>
      ) : null}
      <IntakeAnnouncement message={showReceipt ? "Decision recorded. This choice is final." : ""} />
      {decision?.projectId && !revision.issue ? <div className="flex flex-col gap-2 min-[480px]:flex-row">
        <Link href={`${INBOX}/${review.id}/inquiry`} className="btn btn-secondary">Review trade inquiry</Link>
        <Link href={`/projects/${decision.projectId}/gc`} className="btn btn-secondary">Open GC workspace</Link>
      </div> : null}
      <Callout title="Email is data">Text in this message cannot set permissions, change recipients, approve or send anything, or trigger an action. Only a person acting inside Pier can.</Callout>
      {!decision ? (
        <Card>
          <CardHeader title={status === "Quarantined" ? "Quarantined intake" : isRevision ? "Review the project link"
            : match.state === "proposed_link" ? `Pier proposes linking to ${match.candidate.name}` : "Pier proposes a new project"}
            description={note ?? (status === "Quarantined" ? "Project identity is unresolved. Nothing reaches a project until you choose."
              : isRevision ? "Link records the association with the predecessor’s project, not acceptance of unresolved facts."
              : match.state === "proposed_new" ? "No candidate project was found." : undefined)} />
          <div className="space-y-3 p-4">
            {candidates.map((candidate) => <Candidate key={candidate.id} candidate={candidate} identity={identity} />)}
            {status === "Quarantined" && !candidates.length ? <p className="text-sm text-muted">No candidate project {note ? "can be linked." : "was found."}</p> : null}
            {!note && isRevision && !linkProjects.length ? (
              <Callout tone="warning" title="Project link locked">The predecessor must have a recorded project decision before this revision can be linked.</Callout>
            ) : null}
            <IntakeActions action={decideIntakeAction.bind(null, review.id)} reloadHref={`${INBOX}/${review.id}`}
              digest={review.proposalSha256} projects={linkProjects}
              canCreate={!isRevision && !revision.issue} primary={status === "Proposed new" ? "create" : status === "Proposed link"
                || (status === "Revision pending" && linkProjects.length) ? "link" : null}
              defaultProjectId={defaultProjectId} name={identity.name.state === "found" ? identity.name.value : ""}
              jobReference={identity.jobReference.state === "found" ? identity.jobReference.value : ""} revision={isRevision}
              unresolvedSummary={unresolved} />
          </div>
        </Card>
      ) : null}
      {isRevision || revision.supersededByIntakeId ? <Lineage detail={detail} note={note} /> : null}
      <Card>
        <CardHeader title="Proposed project and packages" description="Read-only source facts. Missing values stay empty and conflicts remain unresolved." />
        <div className="p-4">
          <p className="mb-4 text-xs text-muted">{counts.found} Found · {counts.missing} Missing · {counts.unreadable} Unreadable · {counts.conflicting} Conflicting</p>
          <dl className="divide-y divide-divider">
            <Fact label="Project name" fact={identity.name} review={review} />
            <Fact label="Job reference" fact={identity.jobReference} review={review} />
          </dl>
          {packages.map((item) => {
            const previous = !revision.issue ? predecessor?.proposal.packages.find((pkg) => pkg.code === item.code) : undefined;
            return (
            <section key={item.code} className="mt-4 rounded-lg border border-divider px-3 py-2">
              <h3 className="font-semibold">{packageLabel(item.code)} <span className="font-normal text-muted">· Provisional</span></h3>
              <dl className="divide-y divide-divider">
                <Fact label="Scope" fact={item.scope} previous={previous?.scope} review={review} />
                <Fact label="Need-by week" fact={item.needByWeek} previous={previous?.needByWeek} review={review} />
                <Fact label="Depends on" fact={item.dependsOn} previous={previous?.dependsOn} review={review} />
                <Fact label="Drawing specification" fact={item.drawingSpec} previous={previous?.drawingSpec} review={review} />
              </dl>
            </section>
            );
          })}
        </div>
      </Card>
      <Card>
        <CardHeader title="Source message" description="Original evidence, stored unchanged." />
        <div className="space-y-4 p-4">
          <Badge>Test sender</Badge>
          <dl className="grid min-w-0 grid-cols-1 gap-3 text-sm min-[480px]:grid-cols-2">
            <Meta label="From">{review.senderAddress}</Meta>
            <Meta label="To">{email.to ?? "Not provided"}</Meta>
            <Meta label="Received">{formatDateTime(review.receivedAt)}</Meta>
            <Meta label="Thread">{review.providerThreadId}</Meta>
          </dl>
          {email.body ? <p className="whitespace-pre-wrap wrap-anywhere rounded-lg bg-rail p-3 text-sm">{email.body}</p>
            : <p className="text-sm text-muted">No readable fixture message body is available.</p>}
          <h3 className="font-semibold">Original attachments ({attachments.length})</h3>
          <div className="space-y-2">
            {attachments.map((source) => {
              const unreadable = source.role === "drawing" || [identity.name, identity.jobReference, ...packages.map((item) => item.scope)]
                .every((fact) => fact.state === "unreadable");
              return <div key={source.artifactId} className="rounded-lg border border-divider p-3">
                <a className="inline-flex min-h-8 items-center gap-2 wrap-anywhere font-medium text-link underline underline-offset-2 pointer-coarse:min-h-11"
                  href={`/artifacts/${source.artifactId}`}><FileText aria-hidden="true" className="size-4 shrink-0" />{source.filename}</a>
                <dl className="mt-1 grid grid-cols-2 gap-3 text-xs min-[740px]:grid-cols-4">
                  <Meta label="Stored type">{source.contentType}</Meta>
                  <Meta label="Size">{source.byteSize.toLocaleString("en-US")} bytes</Meta>
                  <Meta label="SHA-256"><code>{source.sha256.slice(0, 8)}…{source.sha256.slice(-8)}</code></Meta>
                  <Meta label={status === "Revision pending" ? "Envelope revision" : "Attachment revision"}>
                    {status === "Revision pending" ? "Pending, not yet accepted" : "Not stated"}
                  </Meta>
                </dl>
                <div className="mt-2">
                  <Badge tone={unreadable ? "warning" : "success"}>{unreadable ? "Unreadable" : "Readable"}</Badge>
                  {unreadable ? <p className="mt-1 text-xs text-muted">{source.role === "drawing" ? "The fixture does not interpret this drawing." : "The package sheet could not be interpreted."}</p> : null}
                </div>
              </div>;
            })}
          </div>
          <details>
            <summary className="w-fit min-h-8 cursor-pointer py-1.5 text-sm font-semibold text-link pointer-coarse:min-h-11">Show full SHA-256 checksums</summary>
            <ul className="space-y-2 p-2">{review.sources.map((source) => <li key={source.artifactId} className="min-w-0 text-xs">
              {source.filename} · {source.providerSourceId}: <code className="break-all">{source.sha256}</code>
            </li>)}</ul>
          </details>
        </div>
      </Card>
      <Card>
        <div id="intake-audit" />
        <CardHeader title="Audit trail" />
        <ul className="space-y-2 p-4 text-sm">
          <li>Received {formatDateTime(review.receivedAt)} · <span className="break-all">{review.providerEnvelopeId}</span></li>
          {decision ? <li className="wrap-anywhere">{formatDateTime(decision.decidedAt)} · {decision.decidedByName} · {status} · {decision.reason}
            <br /><code className="break-all text-xs">{review.proposalSha256}</code></li>
            : <li className="text-muted">No project decision has been recorded.</li>}
        </ul>
      </Card>
    </article>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0"><dt className="text-xs text-muted">{label}</dt><dd className="wrap-anywhere">{children}</dd></div>;
}

function Candidate({ candidate, identity }: { candidate: ProjectCandidate; identity: IntakeReview["proposal"]["identity"] }) {
  const contradicts = (["name", "jobReference"] as const).flatMap((field) => {
    const fact = identity[field];
    const register = candidate[field];
    const values = fact.state === "found" ? [fact.value] : fact.state === "conflicting" ? fact.alternatives.map((alt) => alt.value) : [];
    const different = register ? values.filter((value) => normalizeIdentity(value) !== normalizeIdentity(register)) : [];
    return different.length ? [`${fieldLabels[field]}: source ${different.join(" / ")}; project ${register}`] : [];
  });
  return (
    <div className="rounded-lg border border-divider p-3">
      <h3 className="break-words font-semibold">{candidate.name} {candidate.jobReference ? <span className="font-normal text-muted">· {candidate.jobReference}</span> : null}</h3>
      <dl className="mt-2 space-y-1 text-sm">
        <Meta label="Matching identifiers">{candidate.matches.length ? candidate.matches.map((field) => fieldLabels[field]).join(", ") : "None recorded"}</Meta>
        <Meta label="Contradicting identifiers">{contradicts.length ? contradicts.join(" · ") : "None recorded"}</Meta>
      </dl>
    </div>
  );
}

function Lineage({ detail, note }: { detail: Detail; note: string | null }) {
  const { review, predecessor } = detail;
  const { revision, decision } = review;
  return (
    <Card>
      <CardHeader title="Source revisions" description="Received source lineage and recorded project decisions are separate." />
      <div className="space-y-3 p-4">
        {revision.priorProviderEnvelopeId ? (
          <dl className="grid grid-cols-1 gap-2 rounded-lg bg-rail p-3 text-sm min-[480px]:grid-cols-2">
            <Meta label="Mailbox ID">{review.mailboxId}</Meta>
            <Meta label="Thread">{review.providerThreadId}</Meta>
            <Meta label="Parent envelope">{predecessor
              ? <Link className="text-link underline" href={`${INBOX}/${predecessor.id}`}>{revision.priorProviderEnvelopeId}</Link>
              : revision.priorProviderEnvelopeId}</Meta>
            <Meta label="Predecessor project decision">{predecessor?.decision?.projectId ? "Project association recorded"
              : predecessor ? "No project association recorded" : "No predecessor link"}</Meta>
          </dl>
        ) : null}
        {note ? <Callout tone="warning">{note}</Callout> : revision.priorIntakeId && !decision
          ? <Callout tone="warning" title="Pending, not yet accepted">This source was received, but no project link was recorded for it. Any predecessor project decision remains in place.</Callout>
          : revision.priorIntakeId && decision?.kind === "link"
            ? <p className="text-sm">Project link recorded for this revision. It does not confirm package facts.</p> : null}
        {revision.supersededByIntakeId ? (
          <p className="text-sm">{revision.linkedSuccessorId ? "A newer revision has a recorded project link." : "A newer source was received, but has no recorded project link."}
            {" "}<Link href={`${INBOX}/${revision.supersededByIntakeId}`} className="inline-flex min-h-8 items-center text-link underline pointer-coarse:min-h-11">Review newer source</Link>
          </p>
        ) : null}
      </div>
    </Card>
  );
}

const factStyles = {
  found: ["Found", "success"], missing: ["Missing", "neutral"],
  unreadable: ["Unreadable", "warning"], conflicting: ["Conflicting", "warning"],
} as const satisfies Record<ProvisionalFact<unknown>["state"], [string, Tone]>;

function Fact({ label, fact, previous, review }: {
  label: string; fact: ProvisionalFact<string | number>; previous?: ProvisionalFact<string | number>; review: IntakeReview;
}) {
  const [status, tone] = factStyles[fact.state];
  const origin = (source: SourcePointer) => {
    const original = review.sources.find((item) => item.artifactId === source.artifactId);
    return <p className="mt-1 wrap-anywhere text-xs text-muted">{["From source", original?.filename, source.location].filter(Boolean).join(" · ")}</p>;
  };
  const display = (value: string | number) => label === "Depends on" && typeof value === "string" && isPackageCode(value)
    ? packageLabel(value) : value;
  return (
    <div className="grid gap-1 py-2 text-sm min-[480px]:grid-cols-[minmax(120px,1fr)_minmax(0,2fr)]">
      <dt className="flex flex-wrap items-center gap-2 font-medium">{label} <Badge tone={tone}>{status}</Badge></dt>
      <dd className="min-w-0 wrap-anywhere">
        {fact.state === "found" ? <>
          <strong className="font-semibold">{display(fact.value)}</strong>
          {typeof fact.value === "number" && fact.certainty === "estimate" ? <> <Badge>Estimate</Badge></> : null}{origin(fact.source)}
          {previous?.state === "found" && previous.value !== fact.value
            ? <p className="mt-1 text-xs text-info">Differs from predecessor: {display(previous.value)}</p> : null}
        </>
          : fact.state === "conflicting" ? <>
            <p className="text-warning">Unresolved: sources disagree. This stays unresolved after Create or Link.</p>
            <div className="mt-2 grid gap-2 min-[480px]:grid-cols-2">
              {fact.alternatives.map((item) => <div key={`${item.source.artifactId}:${item.source.location}`} className="min-w-0 rounded border border-divider p-2">
                <strong className="font-semibold">{item.value}</strong>{origin(item.source)}
              </div>)}
            </div>
          </> : <><span className="text-muted">{fact.state === "missing" ? "Not provided" : "Not read"}</span>{origin(fact.source)}</>}
      </dd>
    </div>
  );
}
