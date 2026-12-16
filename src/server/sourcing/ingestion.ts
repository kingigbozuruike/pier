import { createHash } from "node:crypto";
import { inspect } from "node:util";
import type pg from "pg";
import { z } from "zod";
import { ARTIFACT_LIMITS, storeArtifact } from "../artifacts/service";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { isUuid, withTx } from "../db/pool";
import { AppError, conflict, invalid, notFound } from "../errors";
import { MAX_INBOUND_ATTACHMENT_BYTES, omitOversizedAttachments, type MailAdapter, type Mailbox, type RawInboundMessage } from "../mail/adapter";
import { currentEmailText, parseInboundQuote, QUOTE_PARSER_VERSION, readQuotePdf } from "../quotes/inbound-format";
import { materializeInboundQuote } from "../quotes/service";
import type { ObjectStore } from "../storage/object-store";
import { enqueueJob } from "../workflow/jobs";
import { lockSourcingMailbox, mayUseMailbox } from "./approval";
import { canonicalHash, sha256Hex } from "./canonical";

type ReplyKind = "quote_received" | "no_bid" | "needs_review" | "bounce";

type Candidate = {
  id: string; run_id: string; rfq_id: string; rfq_revision_id: string; rfq_reference: string; revision_no: number;
  recipient_email: string; provider_thread_id: string | null; provider_message_id: string | null;
  has_inbound_parent: boolean;
  project_id: string; package_id: string; approved_by: string; batch_item_id: string;
  mailbox_snapshot: Pick<Mailbox, "id" | "provider" | "address">;
};

type Correlation =
  | { candidate: Candidate; reason?: never }
  | { candidate?: never; reason: string; scopedRunId?: string };

const mailAddress = (value: string) => value.trim().toLowerCase();
const messageId = (value: string) => value.trim().replace(/^<([^<>]+)>$/, "$1");

const wholeRfqDecline = new RegExp([
  "^[ \\t]*(?:we[ \\t]+)?",
  "(?:no[ -]bid|declin(?:e|ing)[ \\t]+to[ \\t]+(?:bid|quote)|(?:cannot|unable[ \\t]+to|will[ \\t]+not(?:[ \\t]+be)?)[ \\t]+(?:bid(?:ding)?|quot(?:e|ing)))",
  "(?:[ \\t]+(?:on[ \\t]+)?(?:(?:this|the)[ \\t]+(?:one|rfq|request|project|job)))?",
  "(?:[ \\t]*[,!.][ \\t]*(?:thanks|thank[ \\t]+you|sorry)\\b[^\\r\\n]*)?[.!]?[ \\t]*$",
].join(""), "im");

export function classifyReply(raw: RawInboundMessage): ReplyKind {
  if (raw.envelopeKind === "bounce") return "bounce";
  // Ignore quoted history and keep the unparsed original as evidence.
  const text = currentEmailText(raw.bodyText);
  if (text.trimStart().startsWith("PIER QUOTE 1") || raw.attachments?.some((part) => part.bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
    || /(?:\b(?:price|unit price|total)\s*:\s*(?:\$|[A-Z]{3}\s*)?\s*\d|\$\s*\d)/i.test(text)) {
    return "quote_received";
  }
  if (raw.attachments?.length || /\b(?:pric(?:e|es|ing)|quote)\b[^.\n;]*\b(?:attached|below|enclosed)\b/i.test(text)) {
    return "needs_review";
  }
  if (wholeRfqDecline.test(text)) {
    return "no_bid";
  }
  return "needs_review";
}

async function correlate(tx: pg.PoolClient, mailbox: Mailbox, raw: RawInboundMessage): Promise<Correlation> {
  const thread = raw.providerThreadId ?? null;
  const parent = raw.inReplyTo ? messageId(raw.inReplyTo) : null;
  const refs = [...(raw.subject + "\n" + raw.bodyText).matchAll(/\b(RFQ-[A-Z0-9]{4}-[A-Z0-9]{4})(?:[ \t]+rev[ \t]+(\d+))?\b/gi)];
  const tokens = [...new Set(refs.map((ref) => ref[1]!.toLowerCase()))];
  const { rows } = await tx.query<Candidate>(
    `select o.*, r.project_id, r.package_id, a.approved_by, a.mailbox_snapshot, v.revision_no,
            exists (
              select 1 from inbound_messages i
               where i.org_id = o.org_id and i.mailbox_id = o.mailbox_id
                 and i.provider_message_id = $4 and i.provider_thread_id = $3
                 and i.correlation_status = 'correlated' and i.correlated_outbound_id = o.id
            ) as has_inbound_parent
       from outbound_messages o
       join sourcing_runs r on r.org_id = o.org_id and r.id = o.run_id
       join sourcing_batch_approvals a on a.org_id = o.org_id and a.id = o.approval_id
       join rfq_revisions v on v.org_id = o.org_id and v.id = o.rfq_revision_id
      where o.org_id = $1 and o.mailbox_id = $2 and a.status = 'approved'
        and o.status in ('provider_accepted', 'replied', 'bounced') and o.accepted_at is not null
        and (o.provider_thread_id = $3 or o.provider_message_id = $4 or lower(o.rfq_reference) = any($5::text[]))
      order by o.id for update of o`,
    [mailbox.orgId, mailbox.id, thread, parent, tokens],
  );

  const runIds = new Set(rows.map((row) => row.run_id));
  const scopedRunId = runIds.size === 1 ? rows[0]?.run_id : undefined;
  if (mailAddress(raw.recipientEmail) !== mailbox.address) return { reason: "wrong_mailbox_recipient", scopedRunId };

  const matching = rows.filter((row) =>
    (!thread || row.provider_thread_id === thread)
    && (!parent || row.provider_message_id === parent
      || (thread && raw.envelopeKind !== "bounce" && row.has_inbound_parent))
    && refs.every((ref) => ref[1]!.toLowerCase() === row.rfq_reference.toLowerCase()
      && (!ref[2] || Number(ref[2]) === row.revision_no)),
  );
  if (!matching.length) return { reason: rows.length ? "conflicting_conversation_identifiers" : "unknown_conversation", scopedRunId };
  if (matching.length > 1) return { reason: "ambiguous_conversation", scopedRunId };

  const candidate = matching[0]!;
  if (raw.envelopeKind === "bounce" && !(thread && thread === candidate.provider_thread_id)
    && !(parent && parent === candidate.provider_message_id)) {
    return { reason: "bounce_requires_provider_identifier", scopedRunId };
  }
  const snapshot = candidate.mailbox_snapshot;
  if (snapshot.id !== mailbox.id || snapshot.provider !== mailbox.provider || mailAddress(snapshot.address) !== mailbox.address) {
    return { reason: "mailbox_changed", scopedRunId };
  }
  const sender = mailAddress(raw.senderEmail);
  const expected = mailAddress(candidate.recipient_email);
  const domain = expected.split("@")[1];
  const validEmail = z.email().safeParse(sender).success;
  const supplierDomain = validEmail && sender.split("@")[1] === domain;
  const trustedDsnSender = raw.envelopeKind === "bounce" && (sender === "<>"
    || (validEmail && /^(?:mailer-daemon|postmaster)@/.test(sender)));
  if (sender !== expected && !trustedDsnSender && !(supplierDomain && (thread || parent))) {
    return { reason: "sender_mismatch", scopedRunId };
  }
  return { candidate };
}

async function recordingActor(tx: pg.PoolClient, orgId: string, userId: string): Promise<Actor> {
  if (!isUuid(userId)) throw notFound("Mailbox recorder");
  const { rows } = await tx.query(
    `select m.role, u.display_name, o.name from memberships m
       join users u on u.id = m.user_id join orgs o on o.id = m.org_id
      where m.org_id = $1 and m.user_id = $2`,
    [orgId, userId],
  );
  const row = rows[0];
  if (!row) throw notFound("Mailbox recorder");
  return { orgId, userId, displayName: row.display_name, orgName: row.name, role: row.role };
}

const unsafeText = /[\u0000\uD800-\uDFFF]/u;
const databaseText = z.string().refine((value) => !unsafeText.test(value));
const requiredText = (max: number) => z.string().max(max).refine((value) => value.trim() !== "" && !unsafeText.test(value));
const providerIdSchema = z.string().transform((value) => messageId(value).trim()).pipe(requiredText(500));
const receivedAtSchema = z.date().refine((date) => date.getUTCFullYear() >= -4712);
const bodyLimit = ARTIFACT_LIMITS.inbound_email.maxBytes;
const inboundSchema = z.object({
  providerMessageId: providerIdSchema,
  providerThreadId: requiredText(500).optional(),
  inReplyTo: requiredText(500).optional(),
  senderEmail: requiredText(320),
  senderName: z.string().max(500).pipe(databaseText).optional(),
  recipientEmail: requiredText(320),
  subject: z.string().max(1000).pipe(databaseText),
  bodyText: z.string().max(bodyLimit),
  rawHeaders: z.record(databaseText, databaseText).optional(),
  receivedAt: receivedAtSchema,
  attachments: z.array(z.object({
    filename: requiredText(255), contentType: requiredText(255),
    bytes: z.instanceof(Buffer).refine((bytes) => bytes.length <= MAX_INBOUND_ATTACHMENT_BYTES),
  })).optional(),
  oversizedAttachmentBytes: z.number().int().gt(MAX_INBOUND_ATTACHMENT_BYTES).optional(),
  envelopeKind: z.literal("bounce").optional(),
});

function malformedPayloadHash(message: RawInboundMessage): string {
  const { attachments, ...envelope } = message ?? {};
  const parts = Array.isArray(attachments) ? attachments.map((part) => {
    if (!Buffer.isBuffer(part?.bytes)) return part;
    const { bytes, ...metadata } = part;
    return {
      ...metadata, byteSize: bytes.length,
      sha256: bytes.length <= MAX_INBOUND_ATTACHMENT_BYTES ? createHash("sha256").update(bytes).digest("hex") : undefined,
    };
  }) : attachments;
  return sha256Hex(inspect([envelope, parts], {
    sorted: true, getters: false, customInspect: false, depth: null, maxArrayLength: null, maxStringLength: null,
  }));
}

function identifyInbound(raw: RawInboundMessage) {
  const providerId = providerIdSchema.safeParse(raw?.providerMessageId);
  const message = omitOversizedAttachments(raw);
  const fallbackHash = providerId.success ? null : malformedPayloadHash(message);
  return { message, fallbackHash, id: providerId.success ? providerId.data : "malformed:" + fallbackHash };
}

function parseInbound(message: RawInboundMessage) {
  const parsed = inboundSchema.safeParse(message);
  return parsed.success
    && Buffer.byteLength(JSON.stringify(parsed.data.rawHeaders ?? {})) <= 64 * 1024
    && Buffer.byteLength(parsed.data.bodyText) <= bodyLimit ? parsed.data : null;
}

async function lockInboundDelivery(tx: pg.PoolClient, orgId: string, mailboxId: string, id: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", ["inbound:" + orgId + ":" + mailboxId + ":" + id]);
}

function quarantineEnvelope(message: RawInboundMessage, id: string): z.output<typeof inboundSchema> {
  const safeText = (value: unknown, max: number) => typeof value === "string"
    ? value.slice(0, max).replace(/[\u0000\uD800-\uDFFF]/gu, "") : "";
  const receivedAt = receivedAtSchema.safeParse(message?.receivedAt);
  let bodyText = typeof message?.bodyText === "string" ? message.bodyText : "";
  if (Buffer.byteLength(bodyText) > bodyLimit) {
    const body = Buffer.alloc(bodyLimit);
    bodyText = body.toString("utf8", 0, body.write(bodyText, "utf8"));
  }
  const attachments = Array.isArray(message?.attachments) ? message.attachments.flatMap((part, index) => {
    if (!Buffer.isBuffer(part?.bytes) || part.bytes.length > MAX_INBOUND_ATTACHMENT_BYTES) return [];
    const extension = part.bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) ? ".pdf" : "";
    return [{
      filename: safeText(part.filename, 255).trim() || `attachment-${index + 1}${extension}`,
      contentType: safeText(part.contentType, 255).trim() || "application/octet-stream",
      bytes: part.bytes,
    }];
  }) : undefined;
  return {
    providerMessageId: id,
    providerThreadId: safeText(message?.providerThreadId, 500) || undefined,
    inReplyTo: safeText(message?.inReplyTo, 500) || undefined,
    senderEmail: safeText(message?.senderEmail, 320),
    senderName: safeText(message?.senderName, 500) || undefined,
    recipientEmail: safeText(message?.recipientEmail, 320),
    subject: safeText(message?.subject, 1000),
    bodyText,
    attachments,
    receivedAt: receivedAt.success ? receivedAt.data : new Date(),
  };
}

export async function ingestInboundMessage(
  store: ObjectStore, orgId: string, mailboxId: string, rawMessage: RawInboundMessage, recordedByUserId?: string,
) {
  return withTx(async (tx) => {
    const { mailbox, createdBy } = await lockSourcingMailbox(tx, orgId, mailboxId);
    if (!mayUseMailbox(mailbox)) throw conflict("The sourcing mailbox is not authorized");
    const { message, fallbackHash, id } = identifyInbound(rawMessage);
    await lockInboundDelivery(tx, orgId, mailboxId, id);
    const { rows: [replay] } = await tx.query(
      `select id, correlation_status, quarantine_reason, rfq_reply_id, reply_kind from inbound_messages
        where org_id = $1 and mailbox_id = $2 and provider_message_id = $3`,
      [orgId, mailboxId, id],
    );
    if (replay) return {
      replay: true, inboundId: replay.id as string, correlationStatus: replay.correlation_status as "correlated" | "quarantined",
      quarantineReason: replay.quarantine_reason as string | null, replyId: replay.rfq_reply_id as string | null,
      replyKind: replay.reply_kind as ReplyKind | null,
    };

    const valid = parseInbound(message);
    const raw = valid ?? quarantineEnvelope(message, id);
    let correlation: Correlation;
    if (!valid) {
      correlation = { reason: "invalid_inbound_message" };
    } else {
      const matched = await correlate(tx, mailbox, raw);
      correlation = raw.oversizedAttachmentBytes === undefined ? matched : {
        reason: "attachment_too_large", scopedRunId: matched.candidate ? matched.candidate.run_id : matched.scopedRunId,
      };
    }
    const candidate = correlation.candidate;
    // Lock order everywhere: outbound message, then run, then RFQ (manual replies and quote review lock run then RFQ).
    const runStatus = candidate && (await tx.query<{ status: string }>(
      "select status from sourcing_runs where org_id = $1 and id = $2 for no key update",
      [orgId, candidate.run_id],
    )).rows[0]?.status;
    let superseded = false;
    if (candidate) {
      await tx.query("select id from rfqs where org_id = $1 and id = $2 for key share", [orgId, candidate.rfq_id]);
      const { rows: [revision] } = await tx.query<{ status: string }>(
        "select status from rfq_revisions where org_id = $1 and id = $2 for share", [orgId, candidate.rfq_revision_id],
      );
      superseded = revision?.status === "superseded";
    }
    const actor = await recordingActor(tx, orgId, recordedByUserId ?? candidate?.approved_by ?? createdBy);
    const projectId = candidate?.project_id ?? null;
    const body = !valid || raw.oversizedAttachmentBytes !== undefined || !raw.attachments?.length
      || raw.bodyText.includes("\u0000") || Buffer.from(raw.bodyText).toString() !== raw.bodyText
      ? await storeArtifact(tx, store, actor, {
          projectId, kind: "inbound_email", filename: "message.txt", bytes: Buffer.from(raw.bodyText),
        })
      : null;
    const attachments = [];
    for (const part of raw.attachments ?? []) {
      attachments.push({
        part, artifact: await storeArtifact(tx, store, actor, { projectId, kind: "inbound_attachment", ...part }),
      });
    }
    const rawHash = !valid ? fallbackHash ?? malformedPayloadHash(message) : canonicalHash({
      ...raw, providerMessageId: rawMessage.providerMessageId, receivedAt: raw.receivedAt.toISOString(),
      rawHeaders: Object.entries(raw.rawHeaders ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      attachments: attachments.map(({ part, artifact }) => ({
        filename: part.filename, contentType: part.contentType, sha256: artifact.sha256, byteSize: artifact.byteSize,
      })),
    });
    const replyKind = candidate ? classifyReply(raw) : null;
    let replyId: string | null = null;
    if (candidate && replyKind !== "bounce") {
      const { rows: [reply] } = await tx.query(
        `insert into rfq_replies (org_id, rfq_id, rfq_revision_id, status, stated_replied_at, recorded_by)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [orgId, candidate.rfq_id, candidate.rfq_revision_id,
          replyKind === "no_bid" ? "no_bid" : "received", raw.receivedAt, actor.userId],
      );
      replyId = reply.id;
    }
    const correlationStatus = candidate ? "correlated" : "quarantined";
    const quarantineReason = correlation.reason ?? null;
    const { rows: [inbound] } = await tx.query(
      `insert into inbound_messages (org_id,mailbox_id,provider_message_id,provider_thread_id,in_reply_to,sender_email,
        sender_name,recipient_email,subject,body_text,body_artifact_id,raw_headers,raw_payload_sha256,received_at,
        correlation_status,quarantine_reason,correlated_run_id,correlated_rfq_id,correlated_rfq_revision_id,
        correlated_outbound_id,reply_kind,rfq_reply_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) returning id`,
      [orgId, mailboxId, id, raw.providerThreadId ?? null, raw.inReplyTo ?? null, raw.senderEmail,
        raw.senderName ?? null, raw.recipientEmail, raw.subject, raw.bodyText.replaceAll("\u0000", ""), body?.id ?? null, raw.rawHeaders ?? {},
        rawHash, raw.receivedAt, correlationStatus, quarantineReason, candidate?.run_id, candidate?.rfq_id,
        candidate?.rfq_revision_id, candidate?.id, replyKind, replyId],
    );
    const inboundId: string = inbound.id;
    for (const { part, artifact } of attachments) {
      await tx.query(
        `insert into inbound_attachments (org_id,inbound_message_id,artifact_id,filename,content_type,byte_size,sha256)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [orgId, inboundId, artifact.id, part.filename, part.contentType, artifact.byteSize, artifact.sha256],
      );
    }
    if (candidate && !superseded) {
      let reviewReason: string | null = null;
      if (replyKind === "quote_received" || replyKind === "needs_review") {
        const email = currentEmailText(raw.bodyText);
        const [attachment] = attachments;
        const usePdf = attachments.length === 1 && (!email.trim() || /^quote attached\.?$/i.test(email.trim()));
        const text = !attachments.length ? email : usePdf ? await readQuotePdf(attachment!.part.bytes) : null;
        const artifactId = !attachments.length ? body?.id : usePdf ? attachment!.artifact.id : null;
        const sourceRef = usePdf ? "Retained PDF, page 1" : "Retained email body";
        if (!text || !artifactId) {
          reviewReason = "unsupported_or_unreadable_quote_evidence";
        } else {
          const { rows: [scope] } = await tx.query(
            `select pr.currency, pr.need_by::text
               from rfq_revisions v join package_revisions pr on pr.org_id = v.org_id and pr.id = v.package_revision_id
              where v.org_id = $1 and v.id = $2`,
            [orgId, candidate.rfq_revision_id],
          );
          const { rows: requested } = await tx.query(
            `select id, row_number() over (order by position)::int as position, description, quantity::text, unit from rfq_lines
              where org_id = $1 and rfq_revision_id = $2 order by position`,
            [orgId, candidate.rfq_revision_id],
          );
          const extraction = parseInboundQuote(text, sourceRef, {
            reference: candidate.rfq_reference, currency: scope.currency, needBy: scope.need_by,
            requested: requested as Parameters<typeof parseInboundQuote>[2]["requested"],
          });
          reviewReason = "reason" in extraction ? extraction.reason : await materializeInboundQuote(tx, actor, candidate.rfq_id,
            { id: replyId!, rfqRevisionId: candidate.rfq_revision_id }, { artifactId, sourceRef }, extraction.input);
        }
        if (reviewReason) {
          await tx.query(
            `insert into sourcing_run_exceptions (org_id,run_id,inbound_message_id,kind,severity,message,detail)
             values ($1,$2,$3,'quote_extraction_needs_review','warning','Check the retained supplier quote and enter any unverified fields',$4)`,
            [orgId, candidate.run_id, inboundId, { reason: reviewReason, rfqId: candidate.rfq_id, replyId, parserVersion: QUOTE_PARSER_VERSION }],
          );
        }
      }
      const status = reviewReason ? "needs_review" : replyKind === "bounce" ? "bounced" : replyKind;
      // A delayed replay of an older message is retained but does not reset the latest signal.
      const tracking = await tx.query(
        `update sourcing_rfq_tracking t set status = $4, latest_inbound_id = $5,
               latest_reply_id = coalesce($6::uuid, t.latest_reply_id),
               reply_count = reply_count + case when $6::uuid is null then 0 else 1 end, updated_at = now()
          where t.org_id = $1 and t.run_id = $2 and t.rfq_id = $3
            and (t.latest_reply_id is null or $7 >= (
              select stated_replied_at from rfq_replies where org_id = t.org_id and id = t.latest_reply_id))`,
        [orgId, candidate.run_id, candidate.rfq_id, status, inboundId, replyId, raw.receivedAt],
      );
      if (tracking.rowCount) {
        await tx.query(
          `update outbound_messages set status = $3, updated_at = now()
            where org_id = $1 and id = $2`,
          [orgId, candidate.id, replyKind === "bounce" ? "bounced" : "replied"],
        );
      } else if (replyId) {
        await tx.query(
          `update sourcing_rfq_tracking set reply_count = reply_count + 1, updated_at = now()
            where org_id = $1 and run_id = $2 and rfq_id = $3`, [orgId, candidate.run_id, candidate.rfq_id],
        );
      }
    }
    if (candidate && replyKind === "bounce") {
      if (superseded) {
        await tx.query("update outbound_messages set status = 'bounced', updated_at = now() where org_id = $1 and id = $2",
          [orgId, candidate.id]);
      }
      await tx.query(
        `insert into sourcing_run_exceptions (org_id, run_id, lot_id, kind, severity, message, detail)
         select $1,$2,unnest(lot_ids),'outbound_bounced','warning','An approved RFQ returned a bounce',$4
           from sourcing_batch_items where org_id = $1 and id = $3`,
        [orgId, candidate.run_id, candidate.batch_item_id, { outboundId: candidate.id, rfqId: candidate.rfq_id, inboundId }],
      );
    }
    if (candidate && !superseded && mailbox.provider === "synthetic" && (runStatus === "awaiting_quotes" || runStatus === "recommendation_ready")) {
      await enqueueJob(tx, { orgId, runId: candidate.run_id, kind: "evaluate_sourcing_run", idempotencyKey: "evaluate:inbound:" + inboundId });
    }
    if (!candidate) {
      await tx.query(
        `insert into sourcing_run_exceptions (org_id,run_id,inbound_message_id,kind,severity,message,detail)
         values ($1,$2,$3,'inbound_quarantined','warning','A sourcing mailbox message was quarantined',$4)`,
        [orgId, correlation.scopedRunId ?? null, inboundId, {
          reason: quarantineReason, mailboxId, oversizedAttachmentBytes: raw.oversizedAttachmentBytes,
        }],
      );
    }
    await recordAudit(tx, recordedByUserId ? actor : { orgId, userId: null }, {
      eventType: candidate ? "sourcing.reply_ingested" : "sourcing.inbound_quarantined",
      entityType: "inbound_message", entityId: inboundId, projectId, packageId: candidate?.package_id,
      metadata: { mailboxId, rawHash, replyId, replyKind, quarantineReason },
    });
    await tx.query("delete from inbound_delivery_failures where org_id = $1 and mailbox_id = $2 and provider_message_id = $3",
      [orgId, mailboxId, id]);
    return { replay: false, inboundId, correlationStatus, quarantineReason, replyId, replyKind };
  });
}

const PERSISTENT_INBOUND_FAILURE_THRESHOLD = 3;

function inboundErrorDiagnostic(error: unknown): string {
  if (error instanceof AppError) return `Inbound processing error (${error.code})`;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{1,30})$/.test(code)) {
    return `Inbound processing error (${code})`;
  }
  return "Unexpected inbound processing error";
}

async function recordInboundFailure(orgId: string, mailboxId: string, raw: RawInboundMessage, error: unknown) {
  await withTx(async (tx) => {
    const { mailbox, createdBy } = await lockSourcingMailbox(tx, orgId, mailboxId);
    if (!mayUseMailbox(mailbox)) return;
    const { message, id } = identifyInbound(raw);
    await lockInboundDelivery(tx, orgId, mailboxId, id);
    const ingested = await tx.query(
      "select 1 from inbound_messages where org_id = $1 and mailbox_id = $2 and provider_message_id = $3",
      [orgId, mailboxId, id],
    );
    if (ingested.rowCount) return;

    const valid = parseInbound(message);
    const candidate = valid && valid.oversizedAttachmentBytes === undefined
      ? (await correlate(tx, mailbox, valid)).candidate : undefined;
    const { rows: [failure] } = await tx.query<{ id: string; attempts: number; exception_recorded_at: Date | null }>(
      `insert into inbound_delivery_failures
         (org_id, mailbox_id, provider_message_id, attempts, last_error, correlated_run_id, correlated_rfq_id)
       values ($1,$2,$3,1,$4,$5,$6)
       on conflict (org_id, mailbox_id, provider_message_id) do update
         set attempts = inbound_delivery_failures.attempts + 1, last_error = excluded.last_error, last_failed_at = now(),
             correlated_run_id = excluded.correlated_run_id, correlated_rfq_id = excluded.correlated_rfq_id
       returning id, attempts, exception_recorded_at`,
      [orgId, mailboxId, id, inboundErrorDiagnostic(error), candidate?.run_id, candidate?.rfq_id],
    );
    if (!failure || failure.attempts < PERSISTENT_INBOUND_FAILURE_THRESHOLD || failure.exception_recorded_at) return;

    let exceptionId: string | null = null;
    if (candidate) {
      const { rows } = await tx.query<{ id: string }>(
        `insert into sourcing_run_exceptions (org_id, run_id, kind, severity, message, detail)
         values ($1,$2,'inbound_processing_failed','warning',$3,$4) returning id`,
        [orgId, candidate.run_id, `A reply to ${candidate.rfq_reference} could not be processed and will be retried`,
          { failureId: failure.id, mailboxId, rfqId: candidate.rfq_id }],
      );
      exceptionId = rows[0]!.id;
    } else {
      await recordAudit(tx, await recordingActor(tx, orgId, createdBy), {
        eventType: "sourcing.inbound_processing_failed", entityType: "inbound_delivery_failure", entityId: failure.id,
        metadata: { mailboxId, attempts: failure.attempts },
      });
    }
    await tx.query(
      `update inbound_delivery_failures set exception_recorded_at = now(), exception_id = $3
        where org_id = $1 and id = $2`,
      [orgId, failure.id, exceptionId],
    );
  });
}

export async function pollSourcingMailbox(store: ObjectStore, adapter: MailAdapter, orgId: string, mailboxId: string) {
  const messages = await withTx(async (tx) => {
    const { mailbox } = await lockSourcingMailbox(tx, orgId, mailboxId);
    if (!mayUseMailbox(mailbox)) throw conflict("The sourcing mailbox is not authorized");
    return adapter.pollInbound(mailbox);
  });
  const results = [];
  let failureRecordingUnavailable = false;
  for (const message of messages) {
    try {
      results.push(await ingestInboundMessage(store, orgId, mailboxId, message));
    } catch (error) {
      try {
        await recordInboundFailure(orgId, mailboxId, message, error);
      } catch {
        failureRecordingUnavailable = true;
      }
      results.push({ correlationStatus: "failed" as const, replay: false, inboundId: null,
        quarantineReason: "inbound_processing_failed", replyId: null, replyKind: null });
    }
  }
  if (failureRecordingUnavailable) console.error("Could not record inbound delivery failures for mailbox", mailboxId);
  return results;
}

export async function evaluateRunDeadline(orgId: string, runId: string, now = new Date()) {
  if (!isUuid(runId) || !isUuid(orgId)) throw notFound("Sourcing run");
  if (!Number.isFinite(now.getTime())) throw invalid("Invalid deadline evaluation time");
  return withTx((tx) => markOverdueRfqs(tx, orgId, runId, now));
}

export async function markOverdueRfqs(tx: pg.PoolClient, orgId: string, runId: string, now: Date) {
  const { rows } = await tx.query<{ rfq_id: string }>(
    `with overdue as (
       update sourcing_rfq_tracking t set status = 'overdue', updated_at = now()
         from sourcing_runs r
        where t.org_id = $1 and t.run_id = $2 and t.status = 'awaiting_reply'
          and r.org_id = t.org_id and r.id = t.run_id and r.status in ('awaiting_quotes', 'recommendation_ready')
          and r.response_due < ($3::timestamptz at time zone 'UTC')::date
          and not exists (
            select 1 from rfq_replies p
            join outbound_messages o on o.org_id = p.org_id and o.rfq_revision_id = p.rfq_revision_id
            where p.org_id = t.org_id and p.rfq_id = t.rfq_id and o.run_id = t.run_id
          )
          and not exists (
            select 1 from inbound_delivery_failures f
            where f.org_id = t.org_id and f.correlated_run_id = t.run_id and f.correlated_rfq_id = t.rfq_id
          )
       returning t.org_id,t.run_id,t.rfq_id
     ), logged as (
       insert into sourcing_run_exceptions (org_id,run_id,lot_id,kind,severity,message,detail)
       select t.org_id,t.run_id,unnest(i.lot_ids),'rfq_overdue','warning','The RFQ response deadline passed',
              jsonb_build_object('rfqId', t.rfq_id)
         from overdue t join outbound_messages o on o.org_id = t.org_id and o.run_id = t.run_id and o.rfq_id = t.rfq_id
         join sourcing_batch_items i on i.org_id = o.org_id and i.id = o.batch_item_id
     ) select rfq_id from overdue order by rfq_id`,
    [orgId, runId, now],
  );
  return { overdueRfqIds: rows.map((row) => row.rfq_id) };
}
