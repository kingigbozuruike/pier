import { createHash } from "node:crypto";
import { z } from "zod";
import { requireProject } from "../access";
import { isUuid, withTx } from "../db/pool";
import { requireGmailRetentionHealthy } from "../mail/gmail-pilot-retention";
import { gmailPilotMessageKey } from "../mail/gmail-pilot-store";
import { createProjectInTx } from "../projects/service";
import { canonicalHash } from "../sourcing/canonical";
import { admissionHeaders } from "./gmail-admission";
import { interpretGmailText } from "./model-interpretation";
import { readPackageTableFromSources, type BodyPackageTable } from "./body-packages";
import { readLiveAttachments, type LiveAttachment } from "./live-attachments";
import type { LiveContext } from "./gmail-live-test";

type Proposal = Awaited<ReturnType<typeof interpretGmailText>>;
type ModelOptions = Parameters<typeof interpretGmailText>[3];

/**
 * Live body-only intake: one retained project message is interpreted once under the read and model
 * gates, its body is scanned deterministically for an explicit package table, and the operator
 * decides create, link or reject against the exact proposal digest. No attachment is fetched or
 * stored, nothing is sent, and the record stays in the expiring pilot store: nothing here is
 * promoted into the canonical project tables.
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
  decision: "create" | "link" | "reject" | null;
  project_id: string | null;
  decision_reason: string | null;
  decision_sha256: string | null;
  decided_at: Date | null;
  decided_by_name: string | null;
  expires_at: Date;
}

const selectIntake = `select i.id, i.source_message_id, i.headers, i.body_sha256, i.proposal, i.proposal_sha256,
         i.packages, i.packages_sha256, i.attachment_count, i.attachment_declared_count, i.attachments_sha256,
         i.decision, i.project_id, i.decision_reason, i.decision_sha256, i.decided_at, i.expires_at,
         u.display_name as decided_by_name
    from gc_gmail_live_intakes i left join users u on u.id = i.decided_by`;

export async function recordLiveIntake(ctx: LiveContext, target: { messageId: string; bodySha256: string },
  model: ModelOptions) {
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
    const read = ctx.attachments ? await readLiveAttachments(connector, ctx, metadata)
      : { attachments: [] as LiveAttachment[], declared: 0 };
    const proposal = await interpretGmailText(ctx.actor, "project", { messageId: selected, text }, model,
      async () => { await requireGmailRetentionHealthy(ctx.db); });
    const identity = proposal.facts.filter((fact) => fact.field === "project_name" || fact.field === "job_reference");
    if (!identity.some((fact) => fact.state === "provisional")) {
      throw new Error("Intake has no source-backed project identity");
    }
    return { headers, text, proposal, threadId: metadata.threadId, attachments: read.attachments,
      declared: read.declared };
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
  const id = await withTx(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `insert into gc_gmail_live_intakes
         (org_id, binding_id, source_message_key, source_message_id, headers, body_sha256, proposal, proposal_sha256,
          packages, packages_sha256, attachment_count, attachments_sha256, attachment_declared_count, created_by, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() + interval '168 hours') returning id`,
      [...scope(ctx), gmailPilotMessageKey(selected), selected, httpHeaders, attested, recorded.proposal,
        proposalSha256, packages, packagesSha256, recorded.attachments.length, attachmentsSha256,
        Math.max(recorded.declared, recorded.attachments.length), ctx.actor.userId],
    ).catch((error: { code?: string }) => {
      if (error.code === "23505") throw new Error("This message is already recorded as a live intake");
      throw error;
    });
    const intakeId = rows[0]!.id;
    for (const [index, item] of recorded.attachments.entries()) {
      await tx.query(
        `insert into gc_gmail_live_intake_attachments
           (org_id, binding_id, intake_id, position, filename, mime_type, size_bytes, sha256, read_state,
            text_sha256, extracted_text, text_truncated, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() + interval '168 hours')`,
        [...scope(ctx), intakeId, index + 1, item.filename, item.mimeType, item.sizeBytes, item.sha256, item.state,
          item.state === "text_read" ? item.textSha256 : null,
          item.state === "text_read" ? item.text : null,
          item.state === "text_read" ? item.truncated : false],
      );
    }
    return intakeId;
  });
  return { id, proposal: recorded.proposal, packages, sha256: proposalSha256, packagesSha256,
    attachmentCount: recorded.attachments.length, attachmentsSha256 };
}

const decisionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), name: z.string().trim().min(1).max(200),
    jobReference: z.string().trim().min(1).max(100), reason: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal("link"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), projectId: z.string().refine(isUuid),
    reason: z.string().trim().min(1).max(500) }),
  z.strictObject({ kind: z.literal("reject"), proposalSha256: z.string().regex(digest),
    packagesSha256: z.string().regex(digest), reason: z.string().trim().min(1).max(500) }),
]);

export async function decideLiveIntake(ctx: LiveContext, id: string, input: z.input<typeof decisionSchema>) {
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
    const { rowCount } = await tx.query(
      `update gc_gmail_live_intakes
          set decision = $4, project_id = $5, decision_reason = $6, decision_sha256 = $7,
              decision_packages_sha256 = $9, decision_attachments_sha256 = attachments_sha256,
              decided_by = $8, decided_at = now()
        where id = $1 and (org_id,binding_id) = ($2,$3) and decision is null and expires_at > clock_timestamp()`,
      [id, ...scope(ctx), parsed.kind, projectId, parsed.reason, row.proposal_sha256, ctx.actor.userId,
        row.packages_sha256],
    );
    if (rowCount !== 1) throw new Error("Live intake decision was not recorded");
    return { id, kind: parsed.kind, projectId };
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

