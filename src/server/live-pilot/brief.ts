import type { Actor } from "../actor";
import type { LiveContext } from "../gc-intake/gmail-live-test";
import { getProjectDocumentation } from "../project-intake/service";
import { formatCalendarDate } from "./copy";
import { listResearchNotes, type StoredResearchNote } from "../gc-intake/web-research";
import type { MergedPackage } from "../project-intake/register";
import type { PilotWork } from "./register";

/**
 * What the screen knows, read once per render.
 *
 * The screen shows one thing: whatever needs the person now. So this returns the single next state —
 * waiting, reading, one notice to approve, or the project itself — and never a list of everything
 * that could be reviewed. The email body is not in this view and never reaches the screen; a document
 * link may open an original.
 */
export type PilotKind = "waiting" | "reading" | "notice" | "project" | "failed" | "held" | "unavailable";

export interface PilotNotice {
  /** Who wrote, as the mailbox states it, and when. */
  from: string;
  receivedAt: Date | null;
  projectName: string;
  jobReference: string | null;
  /** How many documents came with the message. */
  documentCount: number;
  /** Two or three facts a GC recognises, in the message's own words. */
  facts: string[];
  attachments: { filename: string; sizeBytes: number; readable: boolean }[];
  ref: string;
  intakeId: string;
  proposalSha256: string;
  packagesSha256: string;
  readingsSha256: string | null;
}

export interface PilotPackage {
  code: string;
  label: string;
  scope: string | null;
  needByWeek: number | null;
  needByDate: string | null;
  releaseWeek: number | null;
  releaseDate: string | null;
  readiness: string | null;
  dependsOn: string | null;
  documents: number;
}

export interface PilotProject {
  id: string;
  name: string;
  jobReference: string | null;
  location: string | null;
  stage: string | null;
  people: { role: string; name: string }[];
  dates: { label: string; value: string }[];
  documents: { filename: string; receivedAt: Date; readable: boolean; artifactId: string }[];
  packages: PilotPackage[];
  missing: PilotMissing[];
}

/** One concrete thing still owed before a package can be released, and who owes it by when. */
export interface PilotMissing {
  text: string;
  owedBy: string | null;
  due: string | null;
}

export interface PilotResearch {
  notes: { packageCode: string | null; finding: string; citations: { url: string; title: string; publishedOrUpdated: string | null }[] }[];
  state: "idle" | "running" | "done" | "failed";
}

/**
 * What the screen shows, and whether a message also gets a line above the project.
 *
 * Only a notice may stand in place of an approved project: it is the one thing with buttons, and the
 * decision is the person's. Everything else about a newer message is a line above a project that is
 * still theirs to read, so a message Pier cannot read never hides the work it already did.
 */
export type PilotScene =
  | { kind: "notice"; line: null }
  | { kind: "waiting"; line: null }
  | { kind: "reading" | "failed" | "held"; line: null }
  | { kind: "project"; line: "reading" | "failed" | "held" | null };

export function pilotScene(input: { notice: boolean; message: "reading" | "failed" | "held" | null;
  project: boolean }): PilotScene {
  if (input.notice) return { kind: "notice", line: null };
  if (input.project) return { kind: "project", line: input.message };
  if (input.message) return { kind: input.message, line: null };
  return { kind: "waiting", line: null };
}

export interface PilotView {
  kind: PilotKind;
  /** A message on screen beside a project: one line above it, and its retry when one is left. */
  line: "reading" | "failed" | "held" | null;
  /** Everything the project's own rows say once it exists; null before there is a project. */
  work: PilotWork | null;
  /** When Pier last looked at the mailbox, so the screen can say it is watching. */
  checkedAt: Date | null;
  notice: PilotNotice | null;
  project: PilotProject | null;
  failure: { message: string; canRetry: boolean; ref: string | null } | null;
  held: { sender: string } | null;
  unavailable: string | null;
  research: PilotResearch;
}

const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;

interface IntakeView {
  id: string;
  message_key: string;
  headers: { from: string; subject: string; threadId: string };
  proposal: { facts: { field: string; state: string; evidence: { value?: string | number; quote?: string }[] }[] };
  proposal_sha256: string;
  packages_sha256: string;
  readings_sha256: string | null;
  decision: "create" | "link" | "reject" | null;
  project_id: string | null;
  attachment_count: number;
  attachment_declared_count: number;
  received_at: Date | null;
  attachments: { filename: string; sizeBytes: number; readState: string | null }[];
}

/** The intake the screen is working on: the newest one that was not rejected. */
export async function latestIntake(ctx: LiveContext): Promise<IntakeView | null> {
  return newestIntake(ctx, false);
}

/**
 * A message that is still waiting for a person. An approved intake is answered by the project, not by
 * the notice, and it stays on the ledger for a week — so the screen's own work asks this, not
 * `latestIntake`, before it decides whether it may read the next message.
 */
export async function pendingIntake(ctx: LiveContext): Promise<IntakeView | null> {
  return newestIntake(ctx, true);
}

async function newestIntake(ctx: LiveContext, undecided: boolean): Promise<IntakeView | null> {
  const { rows } = await ctx.db.query<{
    id: string; message_key: string; headers: IntakeView["headers"]; proposal: IntakeView["proposal"];
    proposal_sha256: string; packages_sha256: string; readings_sha256: string | null;
    decision: "create" | "link" | "reject" | null; project_id: string | null;
    attachment_count: number; attachment_declared_count: number;
  }>(
    `select i.id, i.source_message_key as message_key, i.headers, i.proposal, i.proposal_sha256, i.packages_sha256,
            i.readings_sha256, i.decision, i.project_id, i.attachment_count, i.attachment_declared_count
       from gc_gmail_live_intakes i
      where (i.org_id,i.binding_id) = ($1,$2) and i.expires_at > clock_timestamp()
        and i.decision is distinct from 'reject' and ($3 = false or i.decision is null)
      order by i.created_at desc, i.id desc limit 1`,
    [...scope(ctx), undecided],
  );
  const row = rows[0];
  if (!row) return null;
  const attachments = await ctx.db.query<{ filename: string; size_bytes: number; read_state: string | null }>(
    `select filename, size_bytes, read_state from gc_gmail_live_intake_attachments
      where (org_id,binding_id,intake_id) = ($1,$2,$3) order by position`,
    [...scope(ctx), row.id],
  );
  const received = await ctx.db.query<{ received_at: Date | null }>(
    `select received_at from gc_gmail_live_inbox_items where (org_id,binding_id,message_key) = ($1,$2,$3)`,
    [...scope(ctx), row.message_key],
  );
  return { ...row, received_at: received.rows[0]?.received_at ?? null,
    attachments: attachments.rows.map((item) => ({ filename: item.filename, sizeBytes: item.size_bytes,
      readState: item.read_state })) };
}

/** The value a field was read with, when it verified. */
function fact(intake: IntakeView, field: string): string | null {
  const found = intake.proposal.facts.find((item) => item.field === field);
  if (!found || (found.state !== "provisional" && found.state !== "unresolved")) return null;
  const value = found.evidence[0]?.value;
  return value === undefined || value === null ? null : String(value).trim() || null;
}

/** The name and job reference the project will be created with: exactly what the message gave. */
export function intakeIdentity(intake: IntakeView) {
  return { name: fact(intake, "project_name"), jobReference: fact(intake, "job_reference") };
}

/**
 * The one notice: who wrote, the project, how many documents, and the facts a GC checks first. The
 * scope of the job is one of them when the email stated one, because it is the fastest thing to
 * disagree with.
 */
export function noticeFor(intake: IntakeView): PilotNotice {
  const identity = intakeIdentity(intake);
  const facts = [fact(intake, "location"), fact(intake, "project_stage"), fact(intake, "scope")]
    .filter((value): value is string => value !== null).map(sentenceStart);
  return {
    from: intake.headers.from, receivedAt: intake.received_at,
    projectName: identity.name ?? "A project Pier could not name",
    jobReference: identity.jobReference,
    documentCount: Math.max(intake.attachment_count, intake.attachment_declared_count),
    // Three at most: a person deciding whether this is their job needs the place, the stage and the
    // scope, and a fourth line is a third thing to read.
    facts: facts.slice(0, 3),
    attachments: intake.attachments.map((item) => ({ filename: item.filename, sizeBytes: item.sizeBytes,
      readable: item.readState === "read" })),
    ref: intake.message_key, intakeId: intake.id, proposalSha256: intake.proposal_sha256,
    packagesSha256: intake.packages_sha256, readingsSha256: intake.readings_sha256,
  };
}

const supported = <T>(value: { state: string; value?: T }): T | null =>
  value.state === "supported" ? (value.value as T) ?? null : null;

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** A fact lifted from a document keeps the document's sentence, not its lower-case start. */
export function sentenceStart(value: string) {
  const text = oneLine(value);
  return /^[a-z]/.test(text) ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/**
 * An open item worth showing is a concrete deliverable with an owner and a time: "Column and beam
 * sizing and the mill order list are owed by the structural engineer in week 12". A line that reports
 * on the documents — that a schedule states no supplier, that a narrative carries the open items — is
 * commentary, and the rule for it is the missing owner or the missing time, not the words used.
 */
export function owedItem(line: string): PilotMissing | null {
  const text = oneLine(line);
  const owner = /\bowed by (?:the )?([a-z][a-z ]{2,40}?)\s+(?:in|by)\s+(?:project )?(week \d{1,3}|\d{1,2} [A-Z][a-z]+ \d{4})/i.exec(text);
  if (!owner) return null;
  const owedBy = owner[1]!.trim();
  const due = owner[2]!.trim();
  const statement = text.slice(0, owner.index).replace(/[\s,;:]+$/, "")
    .replace(/\s+(?:is|are|was|were)\s+owed$/, "").replace(/\s+(?:is|are|was|were)$/, "");
  if (!statement) return null;
  // The packages count in project weeks, so the date an item is owed by does too.
  return { text: sentenceStart(statement), owedBy,
    due: /^week \d/i.test(due) ? sentenceStart(due.replace(/^week /i, "project week ")) : due };
}

/**
 * The open items worth a line on the screen, without the same one said twice. Two documents often
 * state the same owed item — a program says the narrative carries the open items, the schedule names
 * the same two things — so a line whose words are mostly already there is dropped and the first stands.
 */
export function owedLines(lines: string[], limit = 5): PilotMissing[] {
  const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const kept: PilotMissing[] = [];
  for (const item of lines.map(owedItem).filter((line): line is PilotMissing => line !== null)) {
    const mine = words(item.text);
    const repeated = kept.some((other) => {
      const theirs = words(other.text);
      const shared = [...mine].filter((word) => theirs.has(word)).length;
      return mine.size > 0 && shared / Math.min(mine.size, theirs.size) >= 0.6;
    });
    if (!repeated) kept.push(item);
    if (kept.length >= limit) break;
  }
  return kept;
}

function projectPackage(pkg: MergedPackage): PilotPackage {
  const needBy = supported(pkg.needBy);
  const release = supported(pkg.releaseStart);
  return {
    code: pkg.code,
    label: pkg.label,
    // Two documents may describe a package's scope differently. The one that lists packages speaks
    // first, and the disagreement is listed under what is still open rather than hidden.
    scope: pkg.scope.state === "supported" ? oneLine(pkg.scope.value.text)
      : pkg.scope.state === "conflicting" ? oneLine(pkg.scope.alternatives[0]!.value.text) : null,
    needByWeek: needBy?.week ?? null,
    needByDate: needBy?.date ?? null,
    releaseWeek: release?.week ?? null,
    releaseDate: release?.date ?? null,
    readiness: supported(pkg.readiness),
    dependsOn: supported(pkg.dependsOn),
    documents: pkg.documents.length,
  };
}

/** The project as the screen shows it once it exists: what Pier read, with nothing to interpret. */
export async function projectView(actor: Actor, ctx: LiveContext, projectId: string,
  intake: IntakeView | null): Promise<PilotProject> {
  const documentation = await getProjectDocumentation(actor, projectId, ctx.db);
  const fields = documentation.register.projectFields;
  const startDate = supported(documentation.register.startDate);
  const people = [
    { role: "Owner", name: fields.owner.state === "supported" ? oneLine(fields.owner.value.text) : null },
    { role: "Architect", name: fields.architect.state === "supported" ? oneLine(fields.architect.value.text) : null },
  ].filter((person): person is { role: string; name: string } => !!person.name);
  const stage = intake ? fact(intake, "project_stage") : null;
  // A package's maturity is worth a badge only where it differs from the job's own stage; repeating
  // the project's stage on every row says nothing about that package.
  const stageWords = (stage ?? "").toLowerCase();
  const packages = documentation.register.packages.map(projectPackage)
    .map((pkg) => (pkg.readiness && stageWords.includes(pkg.readiness.toLowerCase())
      ? { ...pkg, readiness: null } : pkg))
    .sort((left, right) => (left.needByWeek ?? 999) - (right.needByWeek ?? 999)
      || left.label.localeCompare(right.label));
  // The package list carries each package's own required date, so a key date repeats only what the
  // list does not already say: when the job starts.
  const dates = startDate ? [{ label: "Job start", value: formatCalendarDate(startDate) }] : [];
  return {
    id: documentation.project.id,
    name: documentation.project.name,
    jobReference: documentation.project.jobReference,
    location: documentation.project.location
      ?? (fields.location.state === "supported" ? oneLine(fields.location.value.text) : null),
    stage,
    people,
    dates,
    documents: documentation.documents.map((document) => ({ filename: document.filename,
      receivedAt: document.receivedAt, readable: document.reading.state === "read",
      artifactId: document.artifactId })),
    packages,
    // What is still owed before these packages can be released, in the documents' own words, followed
    // by anything the documents disagree about — both are open items for the same person.
    missing: owedLines(documentation.register.informationNeeded.map((item) => oneLine(item.text))),
  };
}

/** The project as the screen shows it, with the message it was opened from when that is still held. */
export async function loadPilotProject(actor: Actor, ctx: LiveContext, projectId: string): Promise<PilotProject> {
  return projectView(actor, ctx, projectId, await latestIntake(ctx));
}

export async function researchView(db: LiveContext["db"], orgId: string, projectId: string,
  state: PilotResearch["state"]): Promise<PilotResearch> {
  const notes = await listResearchNotes(db, orgId, projectId).catch(() => [] as StoredResearchNote[]);
  // In the order the packages are needed, so a person reads the research beside the package it is about.
  const ordered = [...notes].sort((left, right) => (left.packageCode ?? "").localeCompare(right.packageCode ?? ""));
  return { state, notes: ordered.map((note) => ({ packageCode: note.packageCode, finding: note.finding,
    citations: note.citations.map((citation) => ({ url: citation.url, title: citation.title,
      publishedOrUpdated: citation.publishedOrUpdated })) })) };
}
