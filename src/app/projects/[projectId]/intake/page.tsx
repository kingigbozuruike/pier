import { ArrowLeft, FileText, Info, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { projectIntakeCopy } from "@/components/project-intake/copy";
import { ReadDocumentsForm } from "@/components/project-intake/read-documents";
import { Badge, Callout, Card, CardHeader, EmptyState, PageHeader, formatDateTime } from "@/components/ui";
import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { documentTypeLabels, readinessStates, readingEnabled } from "@/server/project-intake/reading";
import { projectPhaseLabels, projectTypeLabels } from "@/server/project-intake/profile";
import { getProjectDocumentation } from "@/server/project-intake/service";
import type { Evidence, MergedValue, TextValue } from "@/server/project-intake/register";
import { readDocumentsAction } from "./actions";

const readinessLabels: Record<(typeof readinessStates)[number], string> = {
  not_started: "Not started", schematic: "Schematic", design_development: "Design development",
  ready_for_pricing: "Ready for pricing",
};

const size = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  : `${Math.max(1, Math.round(bytes / 1024))} KB`;

function Citations({ evidence }: { evidence: Evidence[] }) {
  return (
    <ul className="mt-1 space-y-1">
      {evidence.map((item) => (
        <li key={`${item.documentId}-${item.line}-${item.quote}`} className="text-xs text-muted">
          <q className="break-words text-fg">{item.quote}</q>{" "}
          <span>{item.document} · line {item.line}</span>
        </li>
      ))}
    </ul>
  );
}

function Fact<T>({ label, value, format = String, placeholder = "Not stated in the documents" }: {
  label: string; value: MergedValue<T>; format?: (value: T) => string; placeholder?: string;
}) {
  if (value.state === "missing") {
    return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="text-sm text-muted">{placeholder}</dd></div>;
  }
  if (value.state === "conflicting") {
    return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="text-sm"><Badge tone="warning">Conflicting</Badge>
        <ul className="mt-1 space-y-2">{value.alternatives.map((item, index) => (
          <li key={index}><span className="font-medium text-fg">{format(item.value)}</span>
            <Citations evidence={item.evidence} /></li>
        ))}</ul></dd></div>;
  }
  return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
    <dd className="text-sm"><span className="font-medium text-fg">{format(value.value)}</span>
      <Citations evidence={value.evidence} /></dd></div>;
}

/**
 * A text fact: the document's extracted value when it gives one, otherwise only its own words. The
 * same sentence is never printed as both the value and the quote.
 */
function TextFact({ label, value, placeholder }: {
  label: string; value: MergedValue<TextValue>; placeholder: string;
}) {
  const text = (item: TextValue) => item.extracted ? item.text : null;
  if (value.state === "missing") {
    return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="text-sm text-muted">{placeholder}</dd></div>;
  }
  if (value.state === "conflicting") {
    return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
      <dd className="text-sm"><Badge tone="warning">Conflicting</Badge>
        <ul className="mt-1 space-y-2">{value.alternatives.map((item, index) => (
          <li key={index}>
            {text(item.value) ? <span className="font-medium text-fg">{text(item.value)}</span>
              : <span className="text-xs font-medium text-muted">The document&rsquo;s words</span>}
            <Citations evidence={item.evidence} />
          </li>
        ))}</ul></dd></div>;
  }
  return <div className="py-2"><dt className="text-xs font-medium text-muted">{label}</dt>
    <dd className="text-sm">
      {text(value.value) ? <><span className="font-medium text-fg">{text(value.value)}</span>
        <Citations evidence={value.evidence} /></>
        : <><span className="text-xs font-medium text-muted">The document&rsquo;s words</span>
          <Citations evidence={value.evidence} /></>}
    </dd></div>;
}

/** A code is shown by the package name the register already knows, with the code for reference. */
const asText = <T,>(value: MergedValue<T>, map: (item: T) => string): MergedValue<TextValue> =>
  value.state === "missing" ? value
    : value.state === "supported" ? { ...value, value: { text: map(value.value), extracted: true } }
      : { ...value, alternatives: value.alternatives.map((item) => ({ ...item, value: { text: map(item.value), extracted: true } })) };

const weekOf = (value: { date: string | null; week: number | null }) =>
  value.date === null && value.week === null ? "Not resolved: the source carries several dates"
    : value.date === null ? `Project week ${value.week}`
      : value.week === null ? value.date : `${value.date} · project week ${value.week}`;

export default async function ProjectIntakePage({ params, searchParams }: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ reading?: string }>;
}) {
  const { projectId } = await params;
  const { reading } = await searchParams;
  const actor = await requireActor();
  const view = await getProjectDocumentation(actor, projectId).catch((error) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  const { project, documents, register } = view;
  const gate = readingEnabled();
  const hasReadings = documents.some((document) => document.reading.state === "read");
  // A fact can only be "not stated" once something was read; before that it is simply unknown.
  const factPlaceholder = documents.length === 0 ? "No documents"
    : !hasReadings ? "Not read yet" : "Not stated in the documents";
  const labelOf = (code: string) => register.packages.find((pkg) => pkg.code === code)?.label ?? code;
  const facts = [
    project.location ? project.location : null,
    project.jobReference ? `Job ${project.jobReference}` : null,
    project.projectType ? projectTypeLabels[project.projectType as keyof typeof projectTypeLabels] : null,
    project.phase ? projectPhaseLabels[project.phase as keyof typeof projectPhaseLabels] : null,
  ].filter(Boolean);

  return (
    <>
      <PageHeader
        eyebrow={
          <Link href={`/projects/${project.id}`} className="mb-2 inline-flex items-center gap-1.5 rounded-sm font-medium text-link hover:underline">
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            {project.name}
          </Link>
        }
        title="Project documents and packages"
        description={facts.length ? `Entered when created: ${facts.join(" · ")}` : "No location, owner or phase was entered."}
        actions={hasReadings ? (
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/projects/${project.id}/gc`} className="btn btn-primary">Open the GC workspace</Link>
            <Link href={`/projects/${project.id}`} className="btn btn-secondary">Project overview</Link>
          </div>
        ) : <Link href={`/projects/${project.id}/gc`} className="btn btn-secondary">GC workspace</Link>}
      />
      {reading === "failed" ? (
        <Callout tone="warning" title={projectIntakeCopy.failedTitle} role="alert">
          {projectIntakeCopy.failedBody}
        </Callout>
      ) : null}
      {register.projectFields.name.state === "supported"
        && project.name.trim().toLowerCase() !== register.projectFields.name.value.text.trim().toLowerCase()
        ? <Callout tone="info" title="The documents name this project differently">
          The documents say <strong>{register.projectFields.name.value.text}</strong>
          {" "}({register.projectFields.name.evidence[0]?.document} · line {register.projectFields.name.evidence[0]?.line}).
          This project is named <strong>{project.name}</strong>. Check that the documents belong to this job before
          using their packages.
        </Callout> : null}
      <Callout title={projectIntakeCopy.bannerTitle}>
        {hasReadings ? projectIntakeCopy.readBanner : projectIntakeCopy.unreadBanner}
      </Callout>
      {view.pending ? (
        <Card className="mt-4">
          <CardHeader title={`${view.pending} document${view.pending === 1 ? "" : "s"} not read yet`}
            description="Classification and package proposals come from the documents themselves." />
          <div className="p-4">
            <ReadDocumentsForm action={readDocumentsAction.bind(null, project.id)} count={view.pending}
              enabled={gate.enabled} reason={gate.reason} />
          </div>
        </Card>
      ) : null}
      <Card className="mt-4">
        <CardHeader title="Source documents" description={`${documents.length} document${documents.length === 1 ? "" : "s"} kept as received`} />
        {documents.length ? (
          <ul className="divide-y divide-divider">
            {documents.map((document) => (
              <li key={document.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 font-medium break-words">
                    <FileText aria-hidden="true" className="size-4 shrink-0 text-muted" />
                    <a href={`/artifacts/${document.artifactId}`} className="text-link hover:underline">{document.filename}</a>
                  </p>
                  <p className="mt-0.5 text-xs text-muted">
                    {document.source === "email" ? "Project email" : "Uploaded"} · {size(document.byteSize)} · {formatDateTime(document.receivedAt)}
                  </p>
                  {document.replacedBy ? (
                    <p className="mt-1 text-xs text-muted">Replaced by {document.replacedBy}; kept as history.</p>
                  ) : null}
                  {document.reading.state === "unreadable" ? (
                    <p className="mt-1 text-xs text-danger">No reading: {document.reading.reason}</p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {document.reading.state === "read" ? (
                    <>
                      <Badge tone="info">{documentTypeLabels[document.reading.reading.documentType]}</Badge>
                      <Badge>{document.reading.reading.packages.length} package{document.reading.reading.packages.length === 1 ? "" : "s"}</Badge>
                    </>
                  ) : document.reading.state === "unreadable" ? <Badge tone="warning">Unreadable</Badge>
                    : <Badge>Not read</Badge>}
                  {document.replacedBy ? <Badge tone="neutral">Replaced</Badge> : null}
                </div>
              </li>
            ))}
          </ul>
        ) : <EmptyState title="No documents"><p>This project was created without documents. Add them from the project email path, or create a project with documents.</p></EmptyState>}
      </Card>
      <Card className="mt-4">
        <CardHeader title="Project facts from the documents"
          description="Only what the documents state, with the line each fact came from. The header shows what the GC entered." />
        <dl className="divide-y divide-divider px-4 py-2">
          <TextFact label="Project name" value={register.projectFields.name} placeholder={factPlaceholder} />
          <TextFact label="Job reference" value={register.projectFields.jobReference} placeholder={factPlaceholder} />
          <TextFact label="Location" value={register.projectFields.location} placeholder={factPlaceholder} />
          <TextFact label="Owner" value={register.projectFields.owner} placeholder={factPlaceholder} />
          <TextFact label="Architect" value={register.projectFields.architect} placeholder={factPlaceholder} />
          <Fact label="Project start" value={register.startDate} placeholder={factPlaceholder} />
        </dl>
      </Card>
      <section className="mt-4" aria-labelledby="packages">
        <h2 id="packages" className="mb-2 text-lg font-semibold text-fg">Candidate packages</h2>
        {register.packages.length ? (
          <div className="grid gap-4 min-[1100px]:grid-cols-2">
            {register.packages.map((pkg) => (
              <Card key={pkg.code}>
                <CardHeader title={pkg.label} description={<span className="font-mono text-xs">{pkg.code}</span>}
                  actions={<Badge tone="info">Provisional</Badge>} />
                <dl className="divide-y divide-divider px-4 py-2">
                  <TextFact label="Scope" value={pkg.scope} placeholder={factPlaceholder} />
                  <Fact label="Estimated quantity" value={pkg.quantity} placeholder={factPlaceholder}
                    format={(value) => `${value.value.toLocaleString("en-US")} ${value.unit}`} />
                  <Fact label="Required on site" value={pkg.needBy} format={weekOf} placeholder={factPlaceholder} />
                  <TextFact label="Depends on" value={asText(pkg.dependsOn, labelOf)} placeholder={factPlaceholder} />
                  <Fact label="Design readiness" value={pkg.readiness} placeholder={factPlaceholder}
                    format={(value) => readinessLabels[value as keyof typeof readinessLabels] ?? value} />
                </dl>
                {pkg.ambiguities.length ? (
                  <ul className="space-y-1 border-t border-divider px-4 py-3 text-xs text-warning">
                    {pkg.ambiguities.map((text) => <li key={text}>{text}</li>)}
                  </ul>
                ) : null}
              </Card>
            ))}
          </div>
        ) : (
          <Card><EmptyState title={documents.length ? "No candidate packages yet" : "No documents"}>
            {documents.length === 0 ? "This project was opened without documents. Add them from the project email path, or open a project with documents."
              : view.pending ? "Read the documents to classify them and propose packages."
                : hasReadings ? "The documents do not state a package Pier can key."
                  : "No document has been read, so nothing is claimed about its packages."}
          </EmptyState></Card>
        )}
      </section>
      {register.ambiguities.length ? (
        <Card className="mt-4">
          <CardHeader title="Flagged for review" description="Nothing here is resolved by guesswork." />
          <ul className="space-y-2 p-4 text-sm">
            {register.ambiguities.map((text) => (
              <li key={text} className="flex gap-2"><ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />{text}</li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Card className="mt-4">
        <CardHeader title="Information needed" description="What the documents leave open before procurement planning." />
        {register.informationNeeded.length ? (
          <ul className="space-y-2 p-4 text-sm">
            {register.informationNeeded.map((item, index) => (
              <li key={`${item.document ?? ""}-${index}`} className="flex gap-2">
                <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
                <span>{item.text}{item.document ? <span className="text-muted"> ({item.document})</span> : null}</span>
              </li>
            ))}
          </ul>
        ) : <p className="p-4 text-sm text-muted">Nothing outstanding is recorded yet.</p>}
      </Card>
    </>
  );
}
