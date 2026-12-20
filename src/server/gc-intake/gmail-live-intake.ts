import { createHash } from "node:crypto";
import { z } from "zod";
import { requireProject } from "../access";
import { storeArtifact } from "../artifacts/service";
import { isUuid, withTx, type Db } from "../db/pool";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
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
         u.display_name as decided_by_name
    from gc_gmail_live_intakes i left join users u on u.id = i.decided_by`;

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
    const identity = proposal.facts.filter((fact) => fact.field === "project_name" || fact.field === "job_reference");
    if (!identity.some((fact) => fact.state === "provisional")) {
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
    jobReference: z.string().trim().min(1).max(100), reason: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal("link"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), readingsSha256, projectId: z.string().refine(isUuid),
    reason: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal("reject"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), readingsSha256, reason: z.string().trim().min(1).max(500) }),
]);

interface PromotedDocumentRow {
  filename: string;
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
  store: ObjectStore | undefined) {
  const { rows } = await tx.query<PromotedDocumentRow>(
    `select filename, bytes, sha256, reading, reading_state, reading_reason, reading_sha256, text_sha256
       from gc_gmail_live_intake_attachments
      where (org_id,binding_id,intake_id) = ($1,$2,$3) and bytes is not null
      order by position`,
    [...scope(ctx), intakeId],
  );
  let attached = 0;
  for (const row of rows) {
    if (!store || !row.bytes) continue;
    // The bytes were held in the expiring row until exactly this decision stored them.
    const artifact = await storeArtifact(tx, store, ctx.actor, { projectId: null, kind: "inbound_attachment",
      filename: row.filename, bytes: row.bytes }, originalArtifactId("gc-live-intake-source-v1",
      ctx.actor.orgId, ctx.binding.bindingId,
      gmailPilotMessageKey(await intakeMessageId(tx, ctx, intakeId)), row.sha256));
    const { rows: documents } = await tx.query<{ id: string }>(
      `insert into gc_project_documents (org_id, project_id, artifact_id, source, created_by)
       values ($1,$2,$3,'email',$4)
       on conflict (org_id, artifact_id) do nothing returning id`,
      [ctx.binding.orgId, projectId, artifact.id, ctx.actor.userId],
    );
    const documentId = documents[0]?.id;
    if (!documentId) continue;
    attached += 1;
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
  return attached;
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
    let projectId: string | null = null;
    if (parsed.kind === "link") {
      projectId = (await requireProject(tx, ctx.actor, parsed.projectId)).id;
    } else if (parsed.kind === "create") {
      const match = await tx.query(
        `select 1 from projects where org_id = $1 and (lower(btrim(name)) = lower($2) or lower(btrim(job_reference)) = lower($3))`,
        [ctx.binding.orgId, parsed.name, parsed.jobReference],
      );
      if (match.rowCount) throw new Error("A project already matches that name or job reference. Review before linking.");
      projectId = (await createProjectInTx(tx, ctx.actor, { name: parsed.name, jobReference: parsed.jobReference })).id;
    }
    const attached = projectId ? await attachAttachments(tx, ctx, id, projectId, store) : 0;
    const { rowCount } = await tx.query(
      `update gc_gmail_live_intakes
          set decision = $4, project_id = $5, decision_reason = $6, decision_sha256 = $7,
              decision_packages_sha256 = $9, decision_attachments_sha256 = attachments_sha256,
              decision_readings_sha256 = readings_sha256, decided_by = $8, decided_at = now()
        where id = $1 and (org_id,binding_id) = ($2,$3) and decision is null and expires_at > clock_timestamp()`,
      [id, ...scope(ctx), parsed.kind, projectId, parsed.reason, row.proposal_sha256, ctx.actor.userId,
        row.packages_sha256],
    );
    if (rowCount !== 1) throw new Error("Live intake decision was not recorded");
    return { id, kind: parsed.kind, projectId, documents: attached };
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

