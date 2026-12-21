import { createHash } from "node:crypto";
import { z } from "zod";
import { requireProject } from "../access";
import { storeArtifact } from "../artifacts/service";
import { isUuid, withTx, type Db } from "../db/pool";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import { mergeReadings } from "../project-intake/register";
import { createProjectInTx } from "../projects/service";
import type { ObjectStore } from "../storage/object-store";
import { canonicalHash } from "../sourcing/canonical";
import { admissionHeaders } from "./gmail-admission";
import { interpretGmailText, type AnthropicMessages } from "./model-interpretation";
import { readPackageTableFromSources, type BodyPackageTable } from "./body-packages";
import { readLiveAttachmentSources, type LiveAttachment, type LiveAttachmentSource } from "./live-attachments";
import { readLiveDocuments, readingsDigest } from "./live-document-reading";
import { originalArtifactId } from "./original";
import type { LiveContext } from "./gmail-live-test";

type Proposal = Awaited<ReturnType<typeof interpretGmailText>>;
type ModelOptions = Parameters<typeof interpretGmailText>[3];

/**
 * Live intake: one retained project message is interpreted once under the read and model gates, its
 * body is scanned deterministically for an explicit package table, and — when the attachment and
 * document gates are on — each readable attachment is read once by the same document reader the GC
 * project intake uses, so the message's own program, schematic, schedule or directory proposes
 * cited packages. The operator decides create, link or reject against the exact digests it saw;
 * that one decision is the only write beyond the expiring pilot store.
 */
const digest = /^[a-f0-9]{64}$/;
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;
const blockedLabels = ["SENT", "SPAM", "TRASH", "DRAFT"];

interface IntakeRow {
  id: string;
  source_message_id: string;
  headers: { from: string; subject: string; threadId: string; messageId: string };
  body_sha256: string;
  proposal: Proposal;
  proposal_sha256: string;
  packages: BodyPackageTable;
  packages_sha256: string;
  attachment_count: number;
  attachment_declared_count: number;
  attachments_sha256: string | null;
  readings_sha256: string | null;
  decision: "create" | "link" | "reject" | null;
  project_id: string | null;
  decision_reason: string | null;
  decision_sha256: string | null;
  decided_at: Date | null;
  decided_by_name: string | null;
  expires_at: Date;
  prior_intake_id: string | null;
  /** The earlier intake this record replaces, on the same Gmail thread. */
  supersedes_subject: string | null;
  supersedes_decided_at: Date | null;
  /** The newer intake on the same thread that replaced this one. */
  superseded_by_id: string | null;
  superseded_by_subject: string | null;
  superseded_by_decided_at: Date | null;
}

async function intakeMessageId(tx: Db, ctx: LiveContext, intakeId: string) {
  const { rows } = await tx.query<{ source_message_id: string }>(
    "select source_message_id from gc_gmail_live_intakes where id = $1 and (org_id,binding_id) = ($2,$3)",
    [intakeId, ...scope(ctx)],
  );
  return rows[0]?.source_message_id ?? "";
}

const selectIntake = `select i.id, i.source_message_id, i.headers, i.body_sha256, i.proposal, i.proposal_sha256,
         i.packages, i.packages_sha256, i.attachment_count, i.attachment_declared_count, i.attachments_sha256,
         i.readings_sha256,
         i.decision, i.project_id, i.decision_reason, i.decision_sha256, i.decided_at, i.expires_at,
         i.prior_intake_id, u.display_name as decided_by_name,
         p.headers->>'subject' as supersedes_subject, p.decided_at as supersedes_decided_at,
         s.id as superseded_by_id, s.headers->>'subject' as superseded_by_subject, s.decided_at as superseded_by_decided_at
    from gc_gmail_live_intakes i left join users u on u.id = i.decided_by
    left join gc_gmail_live_intakes p on p.org_id = i.org_id and p.binding_id = i.binding_id and p.id = i.prior_intake_id
    left join lateral (
      select n.id, n.headers, n.decided_at from gc_gmail_live_intakes n
       where n.org_id = i.org_id and n.binding_id = i.binding_id and n.prior_intake_id = i.id
       order by n.created_at, n.id limit 1) s on true`;

export interface IntakeDocumentOptions {
  /** The document reader's own gate; off means the attachments stay text-only, as before. */
  documents?: { enabled?: boolean; provider?: AnthropicMessages };
}

export async function recordLiveIntake(ctx: LiveContext, target: { messageId: string; bodySha256: string },
  model: ModelOptions, documents?: IntakeDocumentOptions) {
  const attested = z.string().regex(digest).parse(target.bodySha256);
  const selected = messageId.parse(target.messageId);
  const existing = await ctx.db.query(
    "select 1 from gc_gmail_live_intakes where (org_id,binding_id,source_message_key) = ($1,$2,$3)",
    [...scope(ctx), gmailPilotMessageKey(selected)],
  );
  if (existing.rowCount) throw new Error("This message is already recorded as a live intake");
  const recorded = await ctx.pilot.liveTest(async (connector) => {
    const metadata = await connector.inspectTestMessage(ctx.operator, selected, ctx.ready);
    const headers = admissionHeaders(metadata);
    if (headers.invalid) throw new Error("Message quarantined: invalid_metadata");
    if (metadata.labelIds.some((label) => blockedLabels.includes(label))) throw new Error("Message quarantined: excluded_label");
    const text = await connector.readTestText(ctx.operator, metadata, ctx.ready, async () => {
      await requireGmailRetentionHealthy(ctx.db);
    });
    if (createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex") !== attested) {
      throw new Error("Intake quarantined: body digest does not match the retained message");
    }
    // Attachments only when their own enablement gate is on; the body-only record is unchanged otherwise.
    const read = ctx.attachments
      ? await readLiveAttachmentSources(connector, ctx, metadata)
      : { sources: [] as LiveAttachmentSource[], declared: 0 };
    const attachments: LiveAttachment[] = read.sources.map((source) => source.attachment);
    const readings = ctx.attachments && documents?.documents?.enabled
      ? await readLiveDocuments(ctx.actor, attachments, documents.documents) : [];
    const proposal = await interpretGmailText(ctx.actor, "project", { messageId: selected, text }, model,
      async () => { await requireGmailRetentionHealthy(ctx.db); });
    // A name the model had to select from prose is still quoted from the message; only a field with no
    // source at all leaves the project without an identity.
    const identity = proposal.facts.filter((fact) => fact.field === "project_name" || fact.field === "job_reference");
    if (!identity.some((fact) => fact.state === "provisional" || fact.state === "unresolved")) {
      throw new Error("Intake has no source-backed project identity");
    }
    return { headers, text, proposal, threadId: metadata.threadId, attachments, declared: read.declared,
      sources: read.sources, readings };
  });
  const httpHeaders = {
    from: recorded.headers.from, subject: recorded.headers.subject, messageId: selected,
    threadId: recorded.threadId,
  };
  const packages = readPackageTableFromSources([
    { artifact: "Message body", text: recorded.text },
    ...recorded.attachments.flatMap((item) => item.state === "text_read"
      ? [{ artifact: `Attachment ${item.filename}`, text: item.text }] : []),
  ]);
  const proposalSha256 = canonicalHash(recorded.proposal);
  const packagesSha256 = canonicalHash(packages);
  const attachmentsSha256 = recorded.attachments.length
    ? canonicalHash(recorded.attachments.map((item) => ({ filename: item.filename, sha256: item.sha256 }))) : null;
  const readingsSha256 = readingsDigest(recorded.readings);
  const id = await withTx(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into gc_gmail_live_intakes
         (org_id, binding_id, source_message_key, source_message_id, headers, body_sha256, proposal, proposal_sha256,
          packages, packages_sha256, attachment_count, attachments_sha256, attachment_declared_count,
          readings_sha256, created_by, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now() + interval '168 hours') returning id`,
      [...scope(ctx), gmailPilotMessageKey(selected), selected, httpHeaders, attested, recorded.proposal,
        proposalSha256, packages, packagesSha256, recorded.attachments.length, attachmentsSha256,
        Math.max(recorded.declared, recorded.attachments.length), readingsSha256, ctx.actor.userId],
    ).catch((error: { code?: string }) => {
      if (error.code === "23505") throw new Error("This message is already recorded as a live intake");
      throw error;
    });
    const intakeId = rows[0]!.id;
    const readingsBySha = new Map(recorded.readings.map((reading) => [reading.sha256, reading]));
    for (const [index, item] of recorded.attachments.entries()) {
      const source = recorded.sources[index];
      const reading = readingsBySha.get(item.sha256);
      // The exact bytes stay in this expiring row: a rejected or expired intake leaves no file behind,
      // and the accepting decision is what stores them as the project's own document.
      await tx.query(
        `insert into gc_gmail_live_intake_attachments
           (org_id, binding_id, intake_id, position, filename, mime_type, size_bytes, sha256, read_state,
            text_sha256, extracted_text, text_truncated, bytes, reading, reading_state, reading_reason,
            reading_sha256, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now() + interval '168 hours')`,
        [...scope(ctx), intakeId, index + 1, item.filename, item.mimeType, item.sizeBytes, item.sha256, item.state,
          item.state === "text_read" ? item.textSha256 : null,
          item.state === "text_read" ? item.text : null,
          item.state === "text_read" ? item.truncated : false,
          item.state === "text_read" && source ? source.bytes : null,
          reading?.state === "read" ? reading.reading : null,
          reading?.state ?? null,
          reading?.state === "unreadable" ? reading.reason : null,
          reading?.state === "read" ? reading.readingSha256 : null],
      );
    }
    return intakeId;
  });
  return { id, proposal: recorded.proposal, packages, sha256: proposalSha256, packagesSha256,
    attachmentCount: recorded.attachments.length, attachmentsSha256, readingsSha256,
    readings: recorded.readings };
}

/** The reading digest is required exactly when the intake recorded document readings. */
const readingsSha256 = z.string().regex(digest).nullish();

const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), readingsSha256, name: z.string().trim().min(1).max(200),
    jobReference: z.string().trim().min(1).max(100).nullish(), reason: z.string().trim().min(1).max(500),
    supersedesIntakeId: z.string().refine(isUuid).nullish() }),
  z.strictObject({ kind: z.literal("link"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), readingsSha256, projectId: z.string().refine(isUuid),
    reason: z.string().trim().min(1).max(500), supersedesIntakeId: z.string().refine(isUuid).nullish() }),
  z.strictObject({ kind: z.literal("reject"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), readingsSha256, reason: z.string().trim().min(1).max(500) }),
]);

/**
 * The project the message describes, as far as its own words and documents go: where it is, who owns
 * it and who designed it. Every value comes from the audit-stored proposal or from a document reading
 * that is already in this expiring row, so a create decision cannot be given facts nobody read.
 */
async function intakeProjectContext(tx: Db, ctx: LiveContext, intakeId: string, proposal: Proposal) {
  const fact = (field: string) => {
    const found = (proposal.facts ?? []).find((item) => item.field === field);
    if (!found || (found.state !== "provisional" && found.state !== "unresolved")) return null;
    const value = found.evidence[0]?.value;
    return value === undefined || value === null ? null : String(value).trim().slice(0, 200) || null;
  };
  const { rows } = await tx.query<{ reading: import("../project-intake/reading").DocumentReading | null }>(
    `select reading from gc_gmail_live_intake_attachments
      where (org_id,binding_id,intake_id) = ($1,$2,$3) and reading_state = 'read' and reading is not null
      order by position`,
    [...scope(ctx), intakeId],
  );
  const merged = mergeReadings(rows.flatMap((row, index) => row.reading
    ? [{ id: String(index + 1), filename: "", reading: row.reading }] : []));
  const field = (value: { state: string; value?: { text: string } }) =>
    value.state === "supported" && value.value ? value.value.text.replace(/\s+/g, " ").trim().slice(0, 200) : null;
  return {
    location: fact("location") ?? field(merged.projectFields.location),
    owner: field(merged.projectFields.owner),
    architect: field(merged.projectFields.architect),
  };
}

interface PromotedDocumentRow {
  filename: string;
  position: number;
  bytes: Buffer | null;
  sha256: string;
  reading: { model?: string } | null;
  reading_state: "read" | "unreadable" | null;
  reading_reason: string | null;
  reading_sha256: string | null;
  text_sha256: string | null;
}

/**
 * The one canonical write an accepted intake makes beyond the project itself: the message's own
 * attachments become that project's documents with the reading the operator reviewed, so the
 * project's document register shows the same cited packages the intake card did. Body-table intake
 * recorded with the document reader off has no originals and promotes nothing.
 */
async function attachAttachments(tx: Db, ctx: LiveContext, intakeId: string, projectId: string,
  store: ObjectStore | undefined, supersedes: string | null = null) {
  const { rows } = await tx.query<PromotedDocumentRow>(
    `select filename, position, bytes, sha256, reading, reading_state, reading_reason, reading_sha256, text_sha256
       from gc_gmail_live_intake_attachments
      where (org_id,binding_id,intake_id) = ($1,$2,$3) and bytes is not null
      order by position`,
    [...scope(ctx), intakeId],
  );
  let attached = 0;
  const attachedDocuments: { id: string; filename: string }[] = [];
  for (const row of rows) {
    if (!store || !row.bytes) continue;
    // The bytes were held in the expiring row until exactly this decision stored them.
    // The position keeps two attachments with identical bytes apart, so the second never collides
    // with the first one's deterministic id.
    const artifact = await storeArtifact(tx, store, ctx.actor, { projectId: null, kind: "inbound_attachment",
      filename: row.filename, bytes: row.bytes }, originalArtifactId("gc-live-intake-source-v1",
      ctx.actor.orgId, ctx.binding.bindingId,
      `${gmailPilotMessageKey(await intakeMessageId(tx, ctx, intakeId))}:${row.position}`, row.sha256));
    const { rows: documents } = await tx.query<{ id: string }>(
      `insert into gc_project_documents (org_id, project_id, artifact_id, source, created_by, source_intake_id)
       values ($1,$2,$3,'email',$4,$5)
       on conflict (org_id, artifact_id) do nothing returning id`,
      [ctx.binding.orgId, projectId, artifact.id, ctx.actor.userId, intakeId],
    );
    const documentId = documents[0]?.id;
    if (!documentId) continue;
    attached += 1;
    attachedDocuments.push({ id: documentId, filename: row.filename });
    if (row.reading_state === "read" && row.reading && row.reading_sha256) {
      await tx.query(
        `insert into gc_document_readings
           (org_id, project_id, document_id, state, model, text_sha256, proposal, proposal_sha256, created_by)
         values ($1,$2,$3,'read',$4,$5,$6,$7,$8)
         on conflict (org_id, document_id) do nothing`,
        [ctx.binding.orgId, projectId, documentId, row.reading.model ?? "claude-haiku-4-5", row.text_sha256,
          row.reading, row.reading_sha256, ctx.actor.userId],
      );
    } else if (row.reading_state === "unreadable") {
      await tx.query(
        `insert into gc_document_readings (org_id, project_id, document_id, state, reason, created_by)
         values ($1,$2,$3,'unreadable',$4,$5)
         on conflict (org_id, document_id) do nothing`,
        [ctx.binding.orgId, projectId, documentId, row.reading_reason ?? "No reading was recorded", ctx.actor.userId],
      );
    }
  }
  // The message that replaces an earlier one wins in the register: the documents it carries replace
  // the prior intake's documents of the same name, and the prior documents stay as history.
  if (supersedes) {
    for (const document of attachedDocuments) {
      await tx.query(
        `insert into gc_project_document_replacements
           (org_id, project_id, document_id, replaced_by_document_id, intake_id)
         select $1, $2, prior.id, $3, $4
           from gc_project_documents prior
           join artifacts a on a.org_id = prior.org_id and a.id = prior.artifact_id
          where prior.org_id = $1 and prior.project_id = $2 and prior.source_intake_id = $5
            and lower(a.original_filename) = lower($6)
         on conflict (org_id, document_id) do nothing`,
        [ctx.binding.orgId, projectId, document.id, intakeId, supersedes, document.filename],
      );
    }
  }
  return attached;
}

/**
 * A superseded intake must be the same Gmail thread's earlier record of this project. The link is
 * recorded with the decision, so a later message can never quietly rewrite what an intake replaced.
 */
async function requireSupersededIntake(db: Db, ctx: LiveContext, id: string, supersedesIntakeId: string,
  projectId: string | null) {
  const { rows: [prior] } = await db.query<{ id: string; project_id: string | null; thread: string | null;
    decision: string | null; has_successor: boolean }>(
    `select p.id, p.project_id, p.headers->>'threadId' as thread, p.decision,
            exists (select 1 from gc_gmail_live_intakes n
                     where n.org_id = p.org_id and n.binding_id = p.binding_id and n.prior_intake_id = p.id) as has_successor
       from gc_gmail_live_intakes p
      where p.id = $1 and (p.org_id,p.binding_id) = ($2,$3) and p.expires_at > clock_timestamp()`,
    [supersedesIntakeId, ...scope(ctx)]);
  if (!prior || prior.id === id) throw new Error("The intake this one supersedes is not recorded here");
  const { rows: [current] } = await db.query<{ thread: string | null }>(
    "select headers->>'threadId' as thread from gc_gmail_live_intakes where id = $1 and (org_id,binding_id) = ($2,$3)",
    [id, ...scope(ctx)]);
  if (!prior.thread || prior.thread !== current?.thread) {
    throw new Error("An intake can only supersede an earlier intake on the same Gmail thread");
  }
  if (prior.decision !== "create" && prior.decision !== "link") {
    throw new Error("Only an intake already linked to this project can be superseded");
  }
  // A revision supersedes the record it replaces, and a record is replaced at most once.
  if (prior.has_successor) throw new Error("That intake is already superseded by a later one");
  if (prior.project_id !== projectId) throw new Error("The superseded intake belongs to another project");
}

export async function decideLiveIntake(ctx: LiveContext, id: string, input: z.input<typeof decisionSchema>,
  store?: ObjectStore) {
  const parsed = decisionSchema.parse(input);
  if (!isUuid(id)) throw new Error("Live intake unavailable");
  await requireGmailRetentionHealthy(ctx.db);
  const { rows: [row] } = await ctx.db.query<IntakeRow>(
    `${selectIntake} where i.id = $1 and (i.org_id,i.binding_id) = ($2,$3) and i.expires_at > clock_timestamp()`,
    [id, ...scope(ctx)],
  );
  if (!row) throw new Error("Live intake unavailable");
  if (row.decision) throw new Error("Live intake already has a decision");
  if (row.proposal_sha256 !== parsed.proposalSha256) throw new Error("Live intake proposal is stale");
  if (row.packages_sha256 !== parsed.packagesSha256) throw new Error("Live intake package table is stale");
  if ((parsed.readingsSha256 ?? null) !== row.readings_sha256) throw new Error("Live intake document readings are stale");
  return withTx(async (tx) => {
    // The read above is outside this transaction, so the row could expire while the decision runs.
    // Re-checking it here refuses before any original is written to the object store.
    const { rowCount: live } = await tx.query(
      `select 1 from gc_gmail_live_intakes
        where id = $1 and (org_id,binding_id) = ($2,$3) and decision is null
          and expires_at > clock_timestamp()`,
      [id, ...scope(ctx)]);
    if (live !== 1) throw new Error("Live intake expired before the decision could be recorded");
    let projectId: string | null = null;
    if (parsed.kind === "link") {
      projectId = (await requireProject(tx, ctx.actor, parsed.projectId)).id;
    } else if (parsed.kind === "create") {
      const match = await tx.query(
        `select 1 from projects where org_id = $1 and (lower(btrim(name)) = lower($2)
           or ($3::text is not null and lower(btrim(job_reference)) = lower($3)))`,
        [ctx.binding.orgId, parsed.name, parsed.jobReference ?? null],
      );
      if (match.rowCount) throw new Error("A project already matches that name or job reference. Review before linking.");
      const context = await intakeProjectContext(tx, ctx, id, row.proposal);
      projectId = (await createProjectInTx(tx, ctx.actor, { name: parsed.name,
        ...(parsed.jobReference ? { jobReference: parsed.jobReference } : {}),
        ...(context.location ? { location: context.location } : {}),
        ...(context.owner ? { owner: context.owner } : {}),
        ...(context.architect ? { architect: context.architect } : {}) })).id;
    }
    // A new project has no earlier record of its own, so a create cannot supersede one: link the
    // message to the project it revises instead.
    if (parsed.kind === "create" && parsed.supersedesIntakeId) {
      throw new Error("A new project cannot supersede an earlier intake; link this message to the project it revises.");
    }
    const supersedes = parsed.kind === "reject" ? null : parsed.supersedesIntakeId ?? null;
    if (supersedes) await requireSupersededIntake(tx, ctx, id, supersedes, projectId);
    const attached = projectId ? await attachAttachments(tx, ctx, id, projectId, store, supersedes) : 0;
    const { rowCount } = await tx.query(
      `update gc_gmail_live_intakes
          set decision = $4, project_id = $5, decision_reason = $6, decision_sha256 = $7,
              decision_packages_sha256 = $9, decision_attachments_sha256 = attachments_sha256,
              decision_readings_sha256 = readings_sha256, decided_by = $8, decided_at = now(),
              prior_intake_id = $10
        where id = $1 and (org_id,binding_id) = ($2,$3) and decision is null and expires_at > clock_timestamp()`,
      [id, ...scope(ctx), parsed.kind, projectId, parsed.reason, row.proposal_sha256, ctx.actor.userId,
        row.packages_sha256, supersedes],
    );
    if (rowCount !== 1) throw new Error("Live intake decision was not recorded");
    return { id, kind: parsed.kind, projectId, supersedes, documents: attached };
  });
}

/** Undecided intakes plus the ones already linked to this project, newest first. */
export async function listLiveIntakes(ctx: LiveContext, projectId: string): Promise<IntakeRow[]> {
  const { rows } = await ctx.db.query<IntakeRow>(
    `${selectIntake}
      where (i.org_id,i.binding_id) = ($1,$2) and i.expires_at > clock_timestamp()
        and (i.decision is null or (i.decision <> 'reject' and i.project_id = $3))
      order by i.created_at desc, i.id limit 20`,
    [...scope(ctx), projectId],
  );
  return rows;
}

/**
 * The audit line a reject leaves. A rejected intake belongs to no project, so it is not in any
 * project's list; the workspace keeps one line per reject, with the actor, time and reason, until
 * the record expires.
 */
export async function listRejectedLiveIntakes(ctx: LiveContext, limit = 10): Promise<IntakeRow[]> {
  const { rows } = await ctx.db.query<IntakeRow>(
    `${selectIntake}
      where (i.org_id,i.binding_id) = ($1,$2) and i.decision = 'reject' and i.expires_at > clock_timestamp()
      order by i.decided_at desc nulls last, i.id limit $3`,
    [...scope(ctx), limit],
  );
  return rows;
}

export async function inspectLiveIntakeMessage(ctx: LiveContext, id: string) {
  const selected = messageId.parse(id);
  return ctx.pilot.liveTest(async (connector) => {
    const metadata = await connector.inspectTestMessage(ctx.operator, selected, ctx.ready);
    const text = await connector.readTestText(ctx.operator, metadata, ctx.ready, async () => {
      await requireGmailRetentionHealthy(ctx.db);
    });
    const headers = admissionHeaders(metadata);
    // Names, types and sizes only: the bytes and their digests are read when the record is written.
    const attachments = ctx.attachments
      ? (await connector.listTestAttachments(ctx.operator, metadata, ctx.ready, async () => {
        await requireGmailRetentionHealthy(ctx.db);
      })).map((part) => ({ filename: part.filename, mimeType: part.mimeType, sizeBytes: part.size }))
      : [];
    return { messageId: selected, threadId: metadata.threadId, sha256: createHash("sha256")
      .update(Buffer.from(text, "utf8")).digest("hex"), from: headers.from, subject: headers.subject, text,
      attachments };
  });
}

