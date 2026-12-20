import { createHash, randomUUID } from "node:crypto";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { getPool, isUuid, type Db } from "../db/pool";
import { invalid, notFound } from "../errors";
import type { ObjectStore } from "../storage/object-store";

export type ArtifactKind = "takeoff_csv" | "quote_evidence" | "inbound_email" | "inbound_attachment" | "project_document";
export type ArtifactContentType = "text/csv" | "application/pdf" | "image/png" | "image/jpeg" | "text/plain"
  | "text/markdown" | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" | "application/octet-stream";

const workbookType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const ARTIFACT_LIMITS: Record<ArtifactKind, { maxBytes: number; types: ArtifactContentType[] }> = {
  takeoff_csv: { maxBytes: 2 * 1024 * 1024, types: ["text/csv"] },
  quote_evidence: { maxBytes: 10 * 1024 * 1024, types: ["application/pdf", "image/png", "image/jpeg"] },
  inbound_email: { maxBytes: 10 * 1024 * 1024, types: ["text/plain"] },
  inbound_attachment: { maxBytes: 10 * 1024 * 1024, types: ["application/octet-stream"] },
  project_document: { maxBytes: 10 * 1024 * 1024, types: ["text/csv", "text/plain", "application/pdf", workbookType] },
};

export interface ArtifactMeta {
  id: string;
  projectId: string | null;
  kind: ArtifactKind;
  sha256: string;
  byteSize: number;
  contentType: ArtifactContentType;
  originalFilename: string;
  createdAt: Date;
}

/**
 * Decides the type from the bytes themselves. The browser-declared type and
 * the file extension are not trusted; a mismatch is rejected by the caller.
 */
export function sniffContentType(bytes: Buffer): ArtifactContentType | null {
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  // An .xlsx file is a zip archive; the local header signatures are the only reliable mark.
  if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)
    && (bytes[3] === 0x04 || bytes[3] === 0x06)) return workbookType;
  if (looksLikeText(bytes)) return "text/csv";
  return null;
}

function looksLikeText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const EXTENSIONS = {
  "text/csv": [".csv"],
  "application/pdf": [".pdf"],
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "text/plain": [".txt"],
  "application/octet-stream": [],
  "text/markdown": [".md", ".markdown"],
  [workbookType]: [".xlsx"],
};

/**
 * A project document is text, a workbook or a PDF, so the name check follows the kind: plain text,
 * CSV and markdown all sniff as text, and the extension is what tells the operator which they sent.
 */
const PROJECT_DOCUMENT_EXTENSIONS: Partial<Record<ArtifactContentType, string[]>> = {
  "text/csv": [".csv", ".txt", ".md", ".markdown", ".tsv"],
  "application/pdf": [".pdf"],
  [workbookType]: [".xlsx"],
};

function cleanFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  // Drop control characters and anything that could break a header.
  const cleaned = base.replace(/[^\w .()\-]/g, "_").trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : "upload";
}

export interface StoreArtifactInput {
  projectId: string | null;
  kind: ArtifactKind;
  filename: string;
  bytes: Buffer;
}

/** Validates, stores privately and records an uploaded original. */
export async function storeArtifact(
  db: Db,
  store: ObjectStore,
  actor: Actor,
  input: StoreArtifactInput,
  retryId?: string,
): Promise<ArtifactMeta> {
  const inbound = input.kind === "inbound_email" || input.kind === "inbound_attachment";
  const projectId = input.projectId === null && inbound && actor.role === "admin"
    ? null : (await requireProject(db, actor, input.projectId ?? "")).id;
  const limits = ARTIFACT_LIMITS[input.kind];
  if (!inbound && input.bytes.length === 0) throw invalid("The file is empty", { file: "The file is empty" });
  if (input.bytes.length > limits.maxBytes) {
    const mb = Math.round(limits.maxBytes / (1024 * 1024));
    throw invalid("The file is too large", { file: `The file is larger than the ${mb} MB limit` });
  }
  const filename = cleanFilename(input.filename);
  const contentType = input.kind === "inbound_email" ? "text/plain"
    : input.kind === "inbound_attachment" ? "application/octet-stream" : sniffContentType(input.bytes);
  if (!contentType || !limits.types.includes(contentType)) {
    const allowed = input.kind === "takeoff_csv" ? "a UTF-8 CSV file"
      : input.kind === "project_document" ? "a CSV, Excel (.xlsx), PDF, text or markdown file"
        : "a PDF, PNG or JPEG file";
    throw invalid("Unsupported file type", { file: `Upload ${allowed}` });
  }
  const lower = filename.toLowerCase();
  const extensions = (input.kind === "project_document" ? PROJECT_DOCUMENT_EXTENSIONS[contentType] : EXTENSIONS[contentType]) ?? [];
  if (!inbound && !extensions.some((ext) => lower.endsWith(ext))) {
    throw invalid("File type mismatch", {
      file: `The file name does not match its contents (expected ${extensions.join(" or ")})`,
    });
  }
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");
  if (retryId && (!inbound || projectId !== null || !isUuid(retryId))) throw invalid("Invalid pre-project artifact ID");
  const id = retryId ?? randomUUID();
  const storageKey = `${actor.orgId}/${id}`;
  try {
    await store.put(storageKey, input.bytes);
  } catch (error) {
    if (!retryId || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await store.get(storageKey);
    if (!existing.equals(input.bytes)) throw invalid("Recovered artifact does not match the original bytes");
  }
  const { rows } = await db.query(
    `insert into artifacts
       (id, org_id, project_id, kind, storage_key, sha256, byte_size, content_type, original_filename, uploaded_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     returning created_at`,
    [id, actor.orgId, projectId, input.kind, storageKey, sha256, input.bytes.length, contentType, filename, actor.userId],
  );
  await recordAudit(db, actor, {
    eventType: "artifact.stored",
    entityType: "artifact",
    entityId: id,
    projectId,
    metadata: { kind: input.kind, sha256, byteSize: input.bytes.length, contentType },
  });
  return {
    id,
    projectId,
    kind: input.kind,
    sha256,
    byteSize: input.bytes.length,
    contentType,
    originalFilename: filename,
    createdAt: rows[0].created_at,
  };
}

async function findArtifact(db: Db, actor: Actor, artifactId: string) {
  if (!isUuid(artifactId)) throw notFound("File");
  const { rows } = await db.query(
    `select id, project_id, kind, storage_key, sha256, byte_size, content_type, original_filename, created_at
       from artifacts where org_id = $1 and id = $2`,
    [actor.orgId, artifactId],
  );
  const row = rows[0];
  if (!row) throw notFound("File");
  try {
    if (row.project_id !== null) await requireProject(db, actor, row.project_id);
    else if (actor.role !== "admin") throw notFound("File");
  } catch {
    throw notFound("File");
  }
  return row;
}

export async function getArtifactMeta(db: Db, actor: Actor, artifactId: string): Promise<ArtifactMeta> {
  const row = await findArtifact(db, actor, artifactId);
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    sha256: row.sha256,
    byteSize: Number(row.byte_size),
    contentType: row.content_type,
    originalFilename: row.original_filename,
    createdAt: row.created_at,
  };
}

export async function readArtifactOriginal(
  store: ObjectStore,
  actor: Actor,
  artifactId: string,
): Promise<{ meta: ArtifactMeta; bytes: Buffer }> {
  const row = await findArtifact(getPool(), actor, artifactId);
  const bytes = await store.get(row.storage_key);
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
    throw new Error(`Stored bytes for artifact ${row.id} do not match the recorded hash`);
  }
  return {
    meta: {
      id: row.id,
      projectId: row.project_id,
      kind: row.kind,
      sha256: row.sha256,
      byteSize: Number(row.byte_size),
      contentType: row.content_type,
      originalFilename: row.original_filename,
      createdAt: row.created_at,
    },
    bytes,
  };
}

/** Authorized download of an original. Verifies the stored bytes and records the download. */
export async function getArtifact(store: ObjectStore, actor: Actor, artifactId: string) {
  const original = await readArtifactOriginal(store, actor, artifactId);
  await recordAudit(getPool(), actor, {
    eventType: "artifact.downloaded",
    entityType: "artifact",
    entityId: original.meta.id,
    projectId: original.meta.projectId,
  });
  return original;
}
