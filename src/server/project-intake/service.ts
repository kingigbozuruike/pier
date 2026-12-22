import { z } from "zod";
import { requireProject, type ProjectRef } from "../access";
import type { Actor } from "../actor";
import { readArtifactOriginal, storeArtifact } from "../artifacts/service";
import { recordAudit } from "../audit";
import { getConfig } from "../config";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import type { AnthropicMessages } from "../gc-intake/model-interpretation";
import { createProjectInTx } from "../projects/service";
import { canonicalHash } from "../sourcing/canonical";
import type { ObjectStore } from "../storage/object-store";
import { documentMimeType, maxProjectDocumentBytes, projectDocumentExtensions, readDocumentText } from "./documents";
import { maxProjectDocuments, projectProfileSchema, type ProjectProfile } from "./profile";
import { ReadingRefused, readDocumentWithModel, readingEnabled, readingOrder, storedReadingSchema, type DocumentReading } from "./reading";
import { mergeReadings, type ProjectDocumentation } from "./register";

export type { ProjectProfile } from "./profile";
export { maxProjectDocuments, projectPhaseLabels, projectProfileSchema, projectPhases, projectTypeLabels, projectTypes } from "./profile";

export interface ProjectDocumentUpload { filename: string; bytes: Buffer }

interface DocumentRow {
  id: string;
  artifactId: string;
  filename: string;
  contentType: string;
  byteSize: number;
  source: "upload" | "email";
  receivedAt: Date;
}

export interface ProjectDocument extends DocumentRow {
  reading: { state: "unread" } | { state: "unreadable"; reason: string; createdAt: Date }
    | { state: "read"; reading: DocumentReading; sha256: string; createdAt: Date };
  /** The document a later message replaced this one with; a replaced reading never feeds the register. */
  replacedBy: string | null;
}

export interface ProjectDocumentationView {
  project: ProjectRef & { location: string | null; ownerName: string | null; architectName: string | null;
    projectType: string | null; phase: string | null };
  documents: ProjectDocument[];
  register: ProjectDocumentation;
  pending: number;
}

/**
 * The GC's own project setup and document reading: the local workspace's admin, whether that is a
 * seeded local identity or the real pilot owner. The project itself is still enforced by
 * `requireProject` on every read, so this only decides who may start a project at all.
 */
export function requireProjectDocumentOperator(actor: Actor) {
  if (getConfig().mode !== "local") throw notFound("Project documents");
  if (actor.role !== "admin") throw notFound("Project documents");
}

function parseProfile(raw: unknown): ProjectProfile {
  const parsed = projectProfileSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = String(first?.path[0] ?? "name");
    throw invalid("Check the project details", { [field]: first?.message ?? "Check this value" });
  }
  return parsed.data;
}

/**
 * Whether the file is a document this project can hold. The bytes decide the type; the name has to
 * agree, so a renamed binary is refused before it is stored or read.
 */
export function acceptDocument(filename: string, bytes: Buffer): { mimeType: string } {
  if (!bytes.length) throw invalid("The file is empty", { documents: `${filename} is empty` });
  if (bytes.length > maxProjectDocumentBytes) {
    throw invalid("A document is too large", { documents: `${filename} is larger than the 10 MB limit` });
  }
  const mimeType = documentMimeType(bytes);
  const lower = filename.toLowerCase();
  const extension = projectDocumentExtensions.find((ext) => lower.endsWith(ext));
  if (!mimeType || !extension || (extension === ".xlsx") !== (mimeType.includes("spreadsheetml"))
    || (extension === ".pdf") !== (mimeType === "application/pdf")) {
    throw invalid("Unsupported document", {
      documents: `${filename} is not a CSV, Excel (.xlsx), PDF, text or markdown document`,
    });
  }
  return { mimeType };
}

/**
 * Create the GC's project from the short form and keep every document it came with. The project is
 * the same `projects` row the project-email intake creates; the originals are private artifacts and
 * nothing is read by a model here, so a failed reading never costs the operator the project.
 */
export async function openGcProject(store: ObjectStore, actor: Actor,
  input: { profile: unknown; documents: ProjectDocumentUpload[] }): Promise<{ project: ProjectRef; documentIds: string[] }> {
  await requireProjectDocumentOperator(actor);
  const profile = parseProfile(input.profile);
  if (input.documents.length > maxProjectDocuments) {
    throw invalid("Too many documents", { documents: `Add at most ${maxProjectDocuments} documents at a time` });
  }
  for (const document of input.documents) acceptDocument(document.filename, document.bytes);

  const project = await withTx(async (tx) => {
    const created = await createProjectInTx(tx, actor, profile);
    const documentIds: string[] = [];
    for (const [index, document] of input.documents.entries()) {
      const artifact = await storeArtifact(tx, store, actor, {
        projectId: created.id, kind: "project_document", filename: document.filename, bytes: document.bytes,
      });
      // Order follows the upload, so a set of documents always reads in the same sequence.
      const { rows } = await tx.query<{ id: string }>(
        `insert into gc_project_documents (org_id, project_id, artifact_id, source, created_by, received_at)
         values ($1, $2, $3, 'upload', $4, now() + make_interval(secs => $5)) returning id`,
        [actor.orgId, created.id, artifact.id, actor.userId, index * 0.001],
      );
      documentIds.push(rows[0]!.id);
    }
    await recordAudit(tx, actor, { eventType: "gc_project.opened", entityType: "project", entityId: created.id,
      projectId: created.id, metadata: { documents: documentIds.length } });
    return { project: created, documentIds };
  });
  return project;
}

async function readDocumentRows(db: Db, actor: Actor, projectId: string): Promise<ProjectDocument[]> {
  const { rows } = await db.query<DocumentRow & {
    readingState: "read" | "unreadable" | null; reason: string | null; proposal: unknown; sha256: string | null;
    readingAt: Date | null; replacedBy: string | null;
  }>(
    `select d.id, d.artifact_id as "artifactId", a.original_filename as filename, a.content_type as "contentType",
            a.byte_size::int as "byteSize", d.source, d.received_at as "receivedAt",
            r.state as "readingState", r.reason, r.proposal, r.proposal_sha256 as sha256, r.created_at as "readingAt",
            replacement.original_filename as "replacedBy"
       from gc_project_documents d
       join artifacts a on a.org_id = d.org_id and a.id = d.artifact_id
       left join gc_document_readings r on r.org_id = d.org_id and r.document_id = d.id
       left join gc_project_document_replacements rep
              on rep.org_id = d.org_id and rep.document_id = d.id
       left join gc_project_documents rd on rd.org_id = rep.org_id and rd.id = rep.replaced_by_document_id
       left join artifacts replacement on replacement.org_id = rd.org_id and replacement.id = rd.artifact_id
      where d.org_id = $1 and d.project_id = $2
      order by d.received_at, a.original_filename, d.id`,
    [actor.orgId, projectId],
  );
  return rows.map((row) => ({
    id: row.id, artifactId: row.artifactId, filename: row.filename, contentType: row.contentType,
    byteSize: row.byteSize, source: row.source, receivedAt: row.receivedAt, replacedBy: row.replacedBy ?? null,
    reading: row.readingState === "read" && row.proposal !== null && row.sha256
      ? { state: "read", reading: storedReadingSchema.parse(row.proposal), sha256: row.sha256, createdAt: row.readingAt! }
      : row.readingState === "unreadable"
        ? { state: "unreadable", reason: row.reason ?? "No text could be read", createdAt: row.readingAt! }
        : { state: "unread" },
  }));
}

export async function getProjectDocumentation(actor: Actor, projectId: string, db: Db = getPool()): Promise<ProjectDocumentationView> {
  await requireProjectDocumentOperator(actor);
  if (!isUuid(projectId)) throw notFound("Project");
  const project = await requireProject(db, actor, projectId);
  const { rows } = await db.query<{ location: string | null; owner_name: string | null; architect_name: string | null;
    project_type: string | null; design_phase: string | null }>(
    `select location, owner_name, architect_name, project_type, design_phase
       from projects where org_id = $1 and id = $2`,
    [actor.orgId, projectId],
  );
  const documents = await readDocumentRows(db, actor, projectId);
  // A replaced document keeps its place in the list as history, but its reading never feeds the
  // register: the message that replaced it is the one that counts.
  const active = documents.filter((document) => document.replacedBy === null);
  const read = active.filter((document) => document.reading.state === "read").map((document) => ({
    id: document.id, filename: document.filename,
    reading: (document.reading as { state: "read"; reading: DocumentReading }).reading,
  }));
  const unreadable = active.filter((document) => document.reading.state === "unreadable").map((document) => ({
    id: document.id, filename: document.filename,
    reason: (document.reading as { state: "unreadable"; reason: string }).reason,
  }));
  const unread = active.filter((document) => document.reading.state === "unread").map((document) => ({
    id: document.id, filename: document.filename,
  }));
  return {
    project: { ...project, location: rows[0]?.location ?? null, ownerName: rows[0]?.owner_name ?? null,
      architectName: rows[0]?.architect_name ?? null, projectType: rows[0]?.project_type ?? null,
      phase: rows[0]?.design_phase ?? null },
    documents,
    register: mergeReadings(read, unreadable, unread),
    pending: unread.length,
  };
}

async function recordReading(db: Db, actor: Actor, projectId: string, documentId: string,
  value: { state: "read"; reading: DocumentReading; textSha256: string } | { state: "unreadable"; reason: string }) {
  if (value.state === "read") {
    const sha256 = canonicalHash(value.reading);
    try {
      await db.query(
        `insert into gc_document_readings
           (org_id, project_id, document_id, state, model, text_sha256, proposal, proposal_sha256, created_by)
         values ($1, $2, $3, 'read', $4, $5, $6, $7, $8)`,
        [actor.orgId, projectId, documentId, value.reading.model, value.textSha256,
          JSON.stringify(value.reading), sha256, actor.userId],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw conflict("This document was already read");
      throw error;
    }
  } else {
    try {
      await db.query(
        `insert into gc_document_readings (org_id, project_id, document_id, state, reason, created_by)
         values ($1, $2, $3, 'unreadable', $4, $5)`,
        [actor.orgId, projectId, documentId, value.reason.slice(0, 300), actor.userId],
      );
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw conflict("This document was already read");
      throw error;
    }
  }
  await recordAudit(db, actor, { eventType: value.state === "read" ? "gc_document.read" : "gc_document.unreadable",
    entityType: "gc_project_document", entityId: documentId, projectId,
    metadata: value.state === "read" ? { model: value.reading.model, packages: value.reading.packages.length } : {} });
}

/**
 * One reading per document at a time, across requests: a second click waits on nothing and pays
 * nothing while the first is still in flight. The lock lives for the reading, not the request.
 */
async function withDocumentLock<T>(documentId: string, fn: () => Promise<T | null>): Promise<T | null> {
  const client = await getPool().connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      `select pg_try_advisory_lock(hashtext('gc_document_reading'), hashtext($1::text)) as locked`, [documentId]);
    if (!rows[0]?.locked) return null;
    try {
      return await fn();
    } finally {
      await client.query(`select pg_advisory_unlock(hashtext('gc_document_reading'), hashtext($1::text))`,
        [documentId]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

/**
 * Read every document that has not been read yet, one metered call per document. A document whose
 * bytes hold no text is recorded as unreadable rather than read; a reading that fails validation is
 * recorded as unreadable with its reason. The project and its originals stay whatever happens.
 */
export async function readProjectDocuments(actor: Actor, projectId: string, store: ObjectStore,
  options?: { enabled?: boolean; provider?: AnthropicMessages }): Promise<{ read: number; unreadable: number;
    pending: number; proposed: number; seeded: number }> {
  await requireProjectDocumentOperator(actor);
  const view = await getProjectDocumentation(actor, projectId);
  // A replaced document never feeds the register, so reading it would be a paid call with no effect.
  const pending = view.documents.filter((document) => document.replacedBy === null
    && document.reading.state === "unread")
    .sort((left, right) => readingOrder(left.filename) - readingOrder(right.filename));
  const known = view.register.packages.map((pkg) => pkg.code);
  let read = 0;
  let unreadable = 0;
  let inFlight = 0;
  for (const document of pending) {
    const outcome = await withDocumentLock(document.id, async () => {
      const { rowCount } = await getPool().query(
        `select 1 from gc_document_readings where org_id = $1 and document_id = $2`, [actor.orgId, document.id]);
      if (rowCount) return "skipped" as const;
      const original = await readArtifactOriginal(store, actor, document.artifactId);
      const text = await readDocumentText(original.bytes);
      if (text.state === "unreadable") {
        await withTx((tx) => recordReading(tx, actor, projectId, document.id, { state: "unreadable", reason: text.reason }));
        return "unreadable" as const;
      }
      try {
        const { reading } = await readDocumentWithModel(actor, document.filename, text.text, { ...options, knownCodes: [...known] });
        for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
        await withTx((tx) => recordReading(tx, actor, projectId, document.id, { state: "read", reading, textSha256: text.textSha256 }));
        return "read" as const;
      } catch (error) {
        if (error instanceof ReadingRefused || error instanceof z.ZodError) {
          await withTx((tx) => recordReading(tx, actor, projectId, document.id, { state: "unreadable", reason: error.message }));
          return "unreadable" as const;
        }
        throw error;
      }
    });
    if (outcome === "read") read += 1;
    else if (outcome === "unreadable") unreadable += 1;
    else if (outcome === null) inFlight += 1;
  }
  // The register follows the readings: the packages these documents cite become the project's own
  // rows, so the GC workspace shows them instead of asking for a takeoff. Nothing is seeded when the
  // project has no reading to stand behind a package.
  const { seedPackagesFromReadings } = await import("./register-seed");
  const seeded = await seedPackagesFromReadings(actor, projectId);
  return { read, unreadable, pending: Math.max(0, pending.length - read - unreadable - inFlight),
    proposed: seeded.proposed, seeded: seeded.seeded };
}

export { readingEnabled };
