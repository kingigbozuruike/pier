import { createHash } from "node:crypto";
import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { storeArtifact } from "../artifacts/service";
import { recordAudit } from "../audit";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { lockSourcingMailbox, mayUseMailbox } from "../sourcing/approval";
import { canonicalHash } from "../sourcing/canonical";
import type { ObjectStore } from "../storage/object-store";
import type { InquiryEnvelope } from "./inquiry";
import { originalArtifactId } from "./original";
import { readSyntheticReplyFacts, type ReplySnapshot } from "./reply-facts";
import { getIntakeReview, lockIntakeWrites, requireFixtureOperator } from "./service";

const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,159}$/);
const fictionalAddress = z.string().trim().toLowerCase().max(254).pipe(z.email()).refine((email) => email.endsWith(".invalid"));
const bytes = (limit: number, min = 0) => z.custom<Buffer>((value) => Buffer.isBuffer(value) && value.length >= min && value.length <= limit);
const original = z.strictObject({ providerSourceId: sourceId, filename: z.string().trim().min(1).max(200), bytes: bytes(512 * 1024) });
const fixtureSchema = z.strictObject({
  source: z.literal("synthetic_trade_reply_v1"),
  providerMessageId: sourceId,
  providerThreadId: sourceId.nullable(),
  inReplyTo: sourceId.nullable(),
  inquiryReference: z.string().refine(isUuid).toLowerCase().nullable(),
  priorProviderMessageId: sourceId.nullable(),
  senderAddress: fictionalAddress,
  recipientAddress: fictionalAddress,
  receivedAt: z.iso.datetime(),
  email: original.extend({ bytes: bytes(1024 * 1024, 1) }),
  attachments: z.array(original).max(4),
  sheetSourceId: sourceId.nullable(),
}).refine((input) => {
  const ids = [input.email.providerSourceId, ...input.attachments.map((item) => item.providerSourceId)];
  return Date.parse(input.receivedAt) >= 0 && new Set(ids).size === ids.length
    && (!input.sheetSourceId || input.attachments.some((item) => item.providerSourceId === input.sheetSourceId));
});

export type SyntheticTradeReply = z.infer<typeof fixtureSchema>;
export type QuarantineReason = "thread_mismatch" | "sender_mismatch" | "recipient_mismatch"
  | "reference_mismatch" | "source_superseded" | "revision_mismatch";

interface AcceptedReceipt {
  id: string;
  intake_id: string;
  project_id: string;
  source_sha256: string;
  approval_sha256: string;
  envelope: InquiryEnvelope;
  provider_message_id: string;
}

interface ReplyRow {
  id: string;
  source: "synthetic_trade_reply_v1";
  mailbox_id: string;
  provider_message_id: string;
  provider_thread_id: string | null;
  in_reply_to: string | null;
  sender_address: string;
  recipient_address: string;
  received_at: Date;
  inquiry_id: string | null;
  prior_reply_id: string | null;
  quarantine_reason: QuarantineReason | null;
  register_snapshot: ReplySnapshot | null;
  envelope_sha256: string;
}

interface ReplySource {
  role: "email" | "attachment";
  providerSourceId: string;
  artifactId: string;
  sha256: string;
  filename: string;
  byteSize: number;
}

type Correlation = { reason: QuarantineReason; receipt?: never; priorReplyId?: never }
  | { reason: null; receipt: AcceptedReceipt; priorReplyId: string | null };

async function correlate(db: Db, actor: Actor, mailboxId: string, reply: SyntheticTradeReply): Promise<Correlation> {
  if (!reply.providerThreadId) return { reason: "thread_mismatch" };
  const { rows: [receipt] } = await db.query<AcceptedReceipt>(
    `select id, intake_id, project_id, source_sha256, approval_sha256, envelope, provider_message_id
       from gc_inquiry_outbox
      where org_id = $1 and mailbox_id = $2 and provider_thread_id = $3 and status = 'provider_accepted'`,
    [actor.orgId, mailboxId, reply.providerThreadId],
  );
  if (!receipt) return { reason: "thread_mismatch" };
  if (reply.senderAddress !== receipt.envelope.recipient.email) return { reason: "sender_mismatch" };
  if (reply.recipientAddress !== receipt.envelope.sender.address) return { reason: "recipient_mismatch" };
  if ((!reply.inReplyTo && !reply.inquiryReference) || (reply.inReplyTo && reply.inReplyTo !== receipt.provider_message_id)
    || (reply.inquiryReference && reply.inquiryReference !== receipt.id) || receipt.envelope.purpose !== "synthetic_availability"
    || canonicalHash(receipt.envelope) !== receipt.approval_sha256) return { reason: "reference_mismatch" };

  const source = await getIntakeReview(actor, receipt.intake_id, db);
  if (source.revision.supersededByIntakeId || source.revision.issue || source.decision?.projectId !== receipt.project_id
    || source.proposalSha256 !== receipt.source_sha256) return { reason: "source_superseded" };

  const { rows: [tip] } = await db.query<Pick<ReplyRow, "id" | "provider_message_id">>(
    `select r.id, r.provider_message_id from gc_trade_replies r
      where r.org_id = $1 and r.mailbox_id = $2 and r.inquiry_id = $3
        and not exists (select 1 from gc_trade_replies n where n.org_id = r.org_id and n.prior_reply_id = r.id)`,
    [actor.orgId, mailboxId, receipt.id],
  );
  if ((tip?.provider_message_id ?? null) !== reply.priorProviderMessageId) return { reason: "revision_mismatch" };
  return { reason: null, receipt, priorReplyId: tip?.id ?? null };
}

async function readSources(db: Db, actor: Actor, replyId: string) {
  const { rows } = await db.query<ReplySource>(
    `select s.role, s.provider_source_id as "providerSourceId", s.artifact_id as "artifactId", a.sha256,
            a.original_filename as filename, a.byte_size::int as "byteSize"
       from gc_trade_reply_sources s join artifacts a on a.org_id = s.org_id and a.id = s.artifact_id
      where s.org_id = $1 and s.reply_id = $2 order by s.role desc, s.provider_source_id`,
    [actor.orgId, replyId],
  );
  return rows;
}

export async function ingestSyntheticTradeReply(store: ObjectStore, actor: Actor, mailboxId: string, input: SyntheticTradeReply) {
  if (!isUuid(mailboxId)) throw notFound("Mailbox");
  const parsed = fixtureSchema.safeParse(input);
  if (!parsed.success) throw invalid("Expected a bounded synthetic trade reply envelope");
  const reply = parsed.data;
  const originals = [
    { role: "email" as const, ...reply.email },
    ...reply.attachments.map((item) => ({ role: "attachment" as const, ...item })).sort((a, b) =>
      a.providerSourceId < b.providerSourceId ? -1 : a.providerSourceId > b.providerSourceId ? 1 : 0),
  ].map((item) => ({ ...item, bytes: Buffer.from(item.bytes) }));
  const receivedAt = new Date(reply.receivedAt).toISOString();
  const digest = canonicalHash({
    source: reply.source, providerMessageId: reply.providerMessageId, providerThreadId: reply.providerThreadId,
    inReplyTo: reply.inReplyTo, inquiryReference: reply.inquiryReference, priorProviderMessageId: reply.priorProviderMessageId,
    senderAddress: reply.senderAddress, recipientAddress: reply.recipientAddress, sheetSourceId: reply.sheetSourceId, receivedAt,
    originals: originals.map(({ bytes, ...item }) => ({ ...item, sha256: createHash("sha256").update(bytes).digest("hex") })) });

  return withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const { mailbox } = await lockSourcingMailbox(tx, actor.orgId, mailboxId);
    if (!mayUseMailbox(mailbox) || mailbox.liveSendEnabled || !mailbox.address.endsWith(".invalid")) throw notFound("Mailbox");
    const { rows: [existing] } = await tx.query<Pick<ReplyRow, "id" | "envelope_sha256" | "quarantine_reason">>(
      "select id, envelope_sha256, quarantine_reason from gc_trade_replies where org_id = $1 and mailbox_id = $2 and provider_message_id = $3",
      [actor.orgId, mailbox.id, reply.providerMessageId],
    );
    if (existing) {
      if (existing.envelope_sha256 !== digest) throw conflict("Reply message ID already belongs to different evidence");
      return { id: existing.id, created: false, quarantineReason: existing.quarantine_reason };
    }
    const match = await correlate(tx, actor, mailbox.id, reply);
    const sources: ReplySource[] = [];
    for (const item of originals) {
      const artifactId = originalArtifactId("gc-trade-reply-source-v1", actor.orgId, mailbox.id, reply.providerMessageId, item.providerSourceId);
      const artifact = await storeArtifact(tx, store, actor, { projectId: null, kind: item.role === "email" ? "inbound_email" : "inbound_attachment",
        filename: item.filename, bytes: item.bytes }, artifactId);
      sources.push({ role: item.role, providerSourceId: item.providerSourceId, artifactId, filename: artifact.originalFilename,
        sha256: artifact.sha256, byteSize: artifact.byteSize });
    }
    const sheet = sources.find((item) => item.providerSourceId === reply.sheetSourceId);
    const snapshot = match.receipt ? readSyntheticReplyFacts(match.receipt.envelope.scope.map((item) => item.code), {
      artifactId: sources[0]!.artifactId, providerSourceId: sources[0]!.providerSourceId,
    }, sheet ? { artifactId: sheet.artifactId, providerSourceId: sheet.providerSourceId,
      bytes: originals.find((item) => item.providerSourceId === sheet.providerSourceId)!.bytes } : undefined) : null;
    const { rows } = await tx.query<{ id: string }>(
      `insert into gc_trade_replies
         (org_id, mailbox_id, provider_message_id, provider_thread_id, in_reply_to, inquiry_reference, prior_provider_message_id,
          sender_address, recipient_address, received_at, source, envelope_sha256, inquiry_id, prior_reply_id,
          quarantine_reason, register_snapshot)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
      [actor.orgId, mailbox.id, reply.providerMessageId, reply.providerThreadId, reply.inReplyTo, reply.inquiryReference,
        reply.priorProviderMessageId, reply.senderAddress, reply.recipientAddress, receivedAt, reply.source, digest,
        match.receipt?.id ?? null, match.priorReplyId ?? null, match.reason, snapshot],
    );
    const id = rows[0]!.id;
    for (const item of sources) await tx.query(
      `insert into gc_trade_reply_sources (org_id, reply_id, provider_source_id, role, artifact_id) values ($1,$2,$3,$4,$5)`,
      [actor.orgId, id, item.providerSourceId, item.role, item.artifactId],
    );
    await recordAudit(tx, actor, { eventType: match.reason ? "gc_trade_reply.quarantined" : "gc_trade_reply.matched",
      entityType: "gc_trade_reply", entityId: id, projectId: match.receipt?.project_id ?? null,
      metadata: { mailboxId: mailbox.id, envelopeSha256: digest,
        ...(match.reason ? { reason: match.reason } : { inquiryId: match.receipt.id }) } });
    return { id, created: true, quarantineReason: match.reason };
  });
}

export async function getTradeReply(actor: Actor, replyId: string) {
  const db = getPool();
  await requireFixtureOperator(db, actor);
  if (!isUuid(replyId)) throw notFound("Trade reply");
  const { rows: [reply] } = await db.query<ReplyRow & { intake_id: string | null }>(
    `select r.*, o.intake_id from gc_trade_replies r left join gc_inquiry_outbox o
         on o.org_id = r.org_id and o.mailbox_id = r.mailbox_id and o.id = r.inquiry_id
      where r.org_id = $1 and r.id = $2`, [actor.orgId, replyId],
  );
  if (!reply) throw notFound("Trade reply");
  return { reply, sources: await readSources(db, actor, replyId) };
}

export async function getInquiryRegister(actor: Actor, intakeId: string) {
  const db = getPool();
  const source = await getIntakeReview(actor, intakeId, db);
  const { rows } = await db.query<ReplyRow & { current: boolean }>(
    `select r.*, not exists (select 1 from gc_trade_replies n where n.org_id = r.org_id and n.prior_reply_id = r.id) as current
       from gc_trade_replies r join gc_inquiry_outbox o on o.org_id = r.org_id and o.mailbox_id = r.mailbox_id and o.id = r.inquiry_id
      where r.org_id = $1 and o.intake_id = $2 order by current desc, r.stored_at desc, r.id`,
    [actor.orgId, intakeId],
  );
  const [current, ...history] = rows;
  if (!current || !source.decision?.projectId) return null;
  const project = await requireProject(db, actor, source.decision.projectId);
  return { current, history, project, historicalSource: !!source.revision.supersededByIntakeId,
    sources: await readSources(db, actor, current.id) };
}
