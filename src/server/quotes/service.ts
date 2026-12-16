import { createHash } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { requirePackage, type PackageRef } from "../access";
import type { Actor } from "../actor";
import { ARTIFACT_LIMITS, storeArtifact } from "../artifacts/service";
import { recordAudit } from "../audit";
import { getPool, isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound, stale, type FieldErrors } from "../errors";
import { decimalsEqual, extend, isPlainDecimal, multiply, negate, roundMoney, sumMoney } from "../money";
import { CURRENCIES } from "../packages/options";
import { trimDecimal } from "../packages/service";
import { requireRfq } from "../rfqs/service";
import type { ObjectStore } from "../storage/object-store";
import { enqueueJob } from "../workflow/jobs";
import { isQuoteDate, QUOTE_PARSER_VERSION } from "./inbound-format";
import { ADJUSTMENTS, LEAD_TIME_TRIGGERS, MAX_EXTRA_QUOTE_LINES, TAX_BASES, type AdjustmentKey } from "./options";

export type ReplyStatus = "awaiting" | "declined" | "no_bid" | "received";
export type QuoteStatus = "captured" | "needs_review" | "reviewed" | "superseded";
export type AdjustmentStatus = "unknown" | "not_applicable" | "known";
export type MatchStatus = "matched" | "unmatched" | "ambiguous";
export type Substitution = "none" | "pending" | "approved" | "rejected";

export interface ReplyView {
  id: string;
  status: Exclude<ReplyStatus, "awaiting">;
  statedRepliedAt: Date;
  note: string | null;
  recordedByName: string;
  rfqRevisionNo: number;
  answersSupersededRevision: boolean;
  retainedEvidence: { id: string; filename: string }[];
}

export interface QuoteSummary {
  id: string;
  revisionNo: number;
  status: QuoteStatus;
  isActive: boolean;
  supplierQuoteRef: string | null;
  rfqRevisionNo: number;
  createdAt: Date;
}

export interface RfqReplyState {
  status: ReplyStatus;
  /** The RFQ revision the buyer says is with the supplier. Replies are recorded against it. */
  sentRevisionNo: number | null;
  hasOpenQuote: boolean;
  replies: ReplyView[];
  quotes: QuoteSummary[];
}

export interface QuoteLineView {
  position: number;
  supplierItemRef: string | null;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  quotedLineTotal: string | null;
  /** Quantity times unit price, rounded once to the currency's minor units. */
  computedLineTotal: string;
  isAlternate: boolean;
  alternateNote: string | null;
  sourceRef: string | null;
  match: {
    status: MatchStatus;
    rfqLineId: string | null;
    conversionFactor: string | null;
    conversionEvidence: string | null;
    substitution: Substitution;
    substitutionDecidedBy: string | null;
    substitutionNote: string | null;
  } | null;
}

export interface RequestedLine {
  id: string;
  position: number;
  itemRef: string | null;
  description: string;
  spec: string | null;
  quantity: string;
  unit: string;
}

export interface QuoteView {
  id: string;
  rfq: { id: string; reference: string; supplierName: string; revisionNo: number };
  pkg: PackageRef;
  packageCurrency: string | null;
  revisionNo: number;
  status: QuoteStatus;
  isActive: boolean;
  answersSupersededRevision: boolean;
  lockVersion: number;
  header: {
    supplierQuoteRef: string | null;
    quoteDate: string | null;
    validUntil: string | null;
    currency: string | null;
    taxBasis: keyof typeof TAX_BASES;
    paymentTerms: string | null;
    deliveryTerms: string | null;
    adjustments: Record<AdjustmentKey, { status: AdjustmentStatus; amount: string | null }>;
    quotedTotal: string | null;
    leadTimeDays: number | null;
    leadTimeTrigger: keyof typeof LEAD_TIME_TRIGGERS;
    leadTimeSource: string | null;
    deliveryLatestDate: string | null;
    deliveryCommitmentSource: string | null;
    remarks: string | null;
  };
  source: {
    kind: "artifact" | "pasted_excerpt" | "human_entry";
    artifact: { id: string; filename: string; sha256: string; byteSize: number } | null;
    pastedExcerpt: string | null;
    sourceRef: string | null;
  };
  reply: { statedRepliedAt: Date; note: string | null };
  lines: QuoteLineView[];
  requested: RequestedLine[];
  totals: {
    /** Sum of the non-alternate lines' computed totals. */
    lines: string;
    /** Lines plus known adjustments. Null while any adjustment is unknown: unknown is not zero. */
    computed: string | null;
    unknownAdjustments: AdjustmentKey[];
  };
  /** What must be fixed before this can be sent for review. */
  blockers: string[];
  /** Quoted and computed amounts that differ. The reviewer must acknowledge them; neither is replaced. */
  discrepancies: string[];
  /** Things that will limit how this quote can be compared. They do not block review. */
  warnings: string[];
  enteredByName: string;
  reviewedByName: string | null;
  reviewedAt: Date | null;
  revisions: QuoteSummary[];
}

type RfqRef = Awaited<ReturnType<typeof requireRfq>>;

async function sentRevision(db: Db, actor: Actor, rfqId: string): Promise<{ id: string; revision_no: number; stated_sent_at: Date } | null> {
  const { rows } = await db.query(
    `select v.id, v.revision_no, coalesce(a.stated_sent_at, o.accepted_at) as stated_sent_at
       from rfq_revisions v
       left join rfq_sent_attestations a on a.org_id = v.org_id and a.rfq_revision_id = v.id
       left join outbound_messages o on o.org_id = v.org_id and o.rfq_revision_id = v.id
      where v.org_id = $1 and v.rfq_id = $2 and v.status = 'marked_sent'
        and coalesce(a.stated_sent_at, o.accepted_at) is not null`,
    [actor.orgId, rfqId],
  );
  return rows[0] ?? null;
}

async function quoteSummaries(db: Db, actor: Actor, rfqId: string): Promise<QuoteSummary[]> {
  const { rows } = await db.query(
    `select q.id, q.revision_no, q.status, q.is_active, q.supplier_quote_ref, q.created_at, v.revision_no as rfq_revision_no
       from quote_revisions q join rfq_revisions v on v.org_id = q.org_id and v.id = q.rfq_revision_id
      where q.org_id = $1 and q.rfq_id = $2 order by q.revision_no desc`,
    [actor.orgId, rfqId],
  );
  return rows.map((r) => ({
    id: r.id,
    revisionNo: r.revision_no,
    status: r.status,
    isActive: r.is_active,
    supplierQuoteRef: r.supplier_quote_ref,
    rfqRevisionNo: r.rfq_revision_no,
    createdAt: r.created_at,
  }));
}

const supersededRfqRevision = "v.status = 'superseded'";

const actionableQuoteDrafts = `from quote_revisions q
       join rfq_replies p on p.org_id = q.org_id and p.id = q.reply_id
      where q.status in ('captured', 'needs_review')
        and not exists (
          select 1 from inbound_messages i
          where i.org_id = p.org_id and i.rfq_reply_id = p.id and i.correlation_status = 'correlated'
            and (exists (
              select 1 from rfq_revisions v where v.org_id = q.org_id and v.id = q.rfq_revision_id and ${supersededRfqRevision}
            ) or exists (
              select 1 from quote_revisions a
              join rfq_replies ar on ar.org_id = a.org_id and ar.id = a.reply_id
              where a.org_id = q.org_id and a.rfq_id = q.rfq_id and a.is_active
                and a.rfq_revision_id = q.rfq_revision_id
                and (ar.stated_replied_at, ar.created_at) > (p.stated_replied_at, p.created_at)
            ))
        )`;

async function openQuoteForCapture(db: Db, actor: Actor, rfqId: string) {
  const { rows } = await db.query(
    `select q.revision_no ${actionableQuoteDrafts}
        and q.org_id = $1 and q.rfq_id = $2
      order by q.revision_no desc limit 1`,
    [actor.orgId, rfqId],
  );
  return rows[0] ?? null;
}

/** Current sent-revision status and the full reply and quote history. */
export async function getReplyState(actor: Actor, rfqId: string): Promise<RfqReplyState> {
  const db = getPool();
  const rfq = await requireRfq(db, actor, rfqId);
  const sent = await sentRevision(db, actor, rfq.id);
  const { rows } = await db.query(
    `select p.id, p.status, p.stated_replied_at, p.note, u.display_name, v.revision_no,
            (${supersededRfqRevision}) as answers_superseded_revision,
            (select jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.original_filename) order by a.original_filename, a.id)
               from inbound_messages i
               join artifacts a on a.org_id = i.org_id and (a.id = i.body_artifact_id or exists (
                 select 1 from inbound_attachments t where t.org_id = i.org_id and t.inbound_message_id = i.id and t.artifact_id = a.id))
              where i.org_id = p.org_id and i.rfq_reply_id = p.id and i.correlation_status = 'correlated'
                and not exists (select 1 from quote_revisions q where q.org_id = p.org_id and q.reply_id = p.id)
            ) as retained_evidence
       from rfq_replies p
       join users u on u.id = p.recorded_by
       join rfq_revisions v on v.org_id = p.org_id and v.id = p.rfq_revision_id
      where p.org_id = $1 and p.rfq_id = $2
      order by p.stated_replied_at desc, p.created_at desc, p.id`,
    [actor.orgId, rfq.id],
  );
  return {
    status: rows.find((r) => r.revision_no === sent?.revision_no)?.status ?? "awaiting",
    sentRevisionNo: sent?.revision_no ?? null,
    hasOpenQuote: Boolean(await openQuoteForCapture(db, actor, rfq.id)),
    replies: rows.map((r) => ({
      id: r.id,
      status: r.status,
      statedRepliedAt: r.stated_replied_at,
      note: r.note,
      recordedByName: r.display_name,
      rfqRevisionNo: r.revision_no,
      answersSupersededRevision: r.answers_superseded_revision,
      retainedEvidence: r.retained_evidence ?? [],
    })),
    quotes: await quoteSummaries(db, actor, rfq.id),
  };
}

export interface RfqReplySummary {
  status: ReplyStatus;
  activeQuoteId: string | null;
  openQuoteId: string | null;
  hasEarlierReply: boolean;
}

/** Reply status and quotes per RFQ of a package, for the package overview. */
export async function listReplyStatuses(actor: Actor, packageId: string): Promise<Map<string, RfqReplySummary>> {
  const db = getPool();
  const pkg = await requirePackage(db, actor, packageId);
  const { rows } = await db.query(
    `select r.id,
            (select p.status from rfq_replies p where p.org_id = r.org_id and p.rfq_revision_id = sent.id
              order by p.stated_replied_at desc, p.created_at desc, p.id limit 1) as status,
            (select q.id from quote_revisions q where q.org_id = r.org_id and q.rfq_revision_id = sent.id and q.is_active) as active_id,
            (select q.id ${actionableQuoteDrafts} and q.org_id = r.org_id and q.rfq_revision_id = sent.id
               order by q.revision_no desc limit 1) as open_id,
            exists (select 1 from rfq_replies p where p.org_id = r.org_id and p.rfq_id = r.id
               and p.rfq_revision_id <> sent.id) as has_earlier_reply
       from rfqs r
       left join rfq_revisions sent on sent.org_id = r.org_id and sent.rfq_id = r.id and sent.status = 'marked_sent'
      where r.org_id = $1 and r.package_id = $2`,
    [actor.orgId, pkg.id],
  );
  return new Map(rows.map((r) => [r.id, {
    status: r.status ?? "awaiting", activeQuoteId: r.active_id, openQuoteId: r.open_id, hasEarlierReply: r.has_earlier_reply,
  }]));
}

const clean = (v: unknown): string => (typeof v === "string" ? v.replace(/\u0000/g, "").trim() : "");

const optionalText = (max: number, label: string) =>
  z
    .unknown()
    .optional()
    .transform((v) => clean(v) || null)
    .refine((v) => v === null || v.length <= max, `Keep ${label} under ${max} characters`);

const replySchema = z.object({
  status: z.enum(["declined", "no_bid", "received"], { message: "Choose what the supplier replied" }),
  repliedAt: z.date({ message: "Enter the date and time of the reply" }),
  note: optionalText(2000, "the note"),
});

export interface EvidenceInput {
  sourceKind?: unknown;
  file?: { filename: string; bytes: Buffer } | null;
  pastedExcerpt?: unknown;
  sourceRef?: unknown;
}

async function insertReply(tx: pg.PoolClient, actor: Actor, rfq: RfqRef, input: unknown) {
  const parsed = replySchema.safeParse(input);
  if (!parsed.success) {
    const errors: FieldErrors = {};
    for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? "_form")] ??= issue.message;
    throw invalid("Check the reply details", errors);
  }
  const d = parsed.data;
  if (d.repliedAt.getTime() > Date.now() + 5 * 60_000) {
    throw invalid("Check the reply details", { repliedAt: "The reply time cannot be in the future" });
  }
  await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfq.id]);
  const sent = await sentRevision(tx, actor, rfq.id);
  if (!sent) throw conflict("Mark this RFQ as sent before recording a reply to it.");
  // A reply is filed under the revision the supplier currently holds, so it cannot predate that revision being sent.
  if (d.repliedAt.getTime() < sent.stated_sent_at.getTime()) {
    throw invalid("Check the reply details", {
      repliedAt: `Revision ${sent.revision_no} was marked sent on ${sent.stated_sent_at.toISOString().slice(0, 16).replace("T", " ")} UTC. A reply to it cannot be earlier than that.`,
    });
  }
  const { rows } = await tx.query(
    `insert into rfq_replies (org_id, rfq_id, rfq_revision_id, status, stated_replied_at, note, recorded_by)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [actor.orgId, rfq.id, sent.id, d.status, d.repliedAt, d.note, actor.userId],
  );
  await recordAudit(tx, actor, {
    eventType: "rfq.reply_recorded",
    entityType: "rfq_reply",
    entityId: rows[0].id,
    projectId: rfq.pkg.project.id,
    packageId: rfq.pkg.id,
    metadata: { rfqId: rfq.id, rfqRevisionNo: sent.revision_no, status: d.status },
  });
  return { id: rows[0].id as string, rfqRevisionId: sent.id, status: d.status, repliedAt: d.repliedAt };
}

/**
 * Validates and stores where a quote came from: an uploaded original, a pasted
 * excerpt, or an entry by the named buyer. All of it is untrusted supplier content.
 */
async function captureEvidence(
  tx: pg.PoolClient,
  store: ObjectStore,
  actor: Actor,
  rfq: RfqRef,
  input: EvidenceInput,
  exceptQuoteId: string | null,
) {
  const sourceRef = optionalText(200, "the source note").safeParse(input.sourceRef);
  if (!sourceRef.success) throw invalid("Check the evidence", { sourceRef: sourceRef.error.issues[0]!.message });
  if (input.sourceKind === "artifact") {
    const file = input.file;
    if (!file || file.bytes.length === 0) throw invalid("Check the evidence", { file: "Choose the quote file (PDF, PNG or JPEG)" });
    if (file.bytes.length <= ARTIFACT_LIMITS.quote_evidence.maxBytes) {
      const sha256 = createHash("sha256").update(file.bytes).digest("hex");
      const { rows } = await tx.query(
        `select q.revision_no from quote_revisions q
           join artifacts a on a.org_id = q.org_id and a.id = q.artifact_id
          where q.org_id = $1 and q.rfq_id = $2 and a.sha256 = $3 and q.id is distinct from $4
          order by q.revision_no desc limit 1`,
        [actor.orgId, rfq.id, sha256, exceptQuoteId],
      );
      if (rows[0]) {
        throw invalid("This file is already recorded", {
          file: `This exact file is already the evidence for quote revision ${rows[0].revision_no}. Nothing was changed.`,
        });
      }
    }
    const artifact = await storeArtifact(tx, store, actor, {
      projectId: rfq.pkg.project.id,
      kind: "quote_evidence",
      filename: file.filename,
      bytes: file.bytes,
    });
    return { kind: "artifact", artifactId: artifact.id, pastedExcerpt: null, sourceRef: sourceRef.data };
  }
  if (input.sourceKind === "pasted_excerpt") {
    const text = clean(typeof input.pastedExcerpt === "string" ? input.pastedExcerpt.replace(/\r\n?/g, "\n") : "");
    if (text === "") throw invalid("Check the evidence", { pastedExcerpt: "Paste the part of the supplier's message that states the quote" });
    if (text.length > 20000) throw invalid("Check the evidence", { pastedExcerpt: "Keep the excerpt under 20,000 characters" });
    return { kind: "pasted_excerpt", artifactId: null, pastedExcerpt: text, sourceRef: sourceRef.data };
  }
  if (input.sourceKind === "human_entry") {
    if (sourceRef.data === null) {
      throw invalid("Check the evidence", { sourceRef: "Say how you received this quote, for example a phone call and with whom" });
    }
    return { kind: "human_entry", artifactId: null, pastedExcerpt: null, sourceRef: sourceRef.data };
  }
  throw invalid("Check the evidence", { sourceKind: "Choose where this quote comes from" });
}

const HEADER_COLUMNS = `supplier_quote_ref, quote_date, valid_until, currency, tax_basis, payment_terms, delivery_terms,
  freight_status, freight_amount, tax_status, tax_amount, fees_status, fees_amount, discount_status, discount_amount,
  quoted_total, lead_time_days, lead_time_trigger, lead_time_source, remarks`;

/** Starts a replacement from the previous revision's values. Matches carry over only when both answer the same RFQ revision. */
async function copyQuoteContent(tx: pg.PoolClient, actor: Actor, fromId: string, toId: string, withMatches: boolean) {
  await tx.query(
    `update quote_revisions t set (${HEADER_COLUMNS}) = (select ${HEADER_COLUMNS} from quote_revisions f where f.org_id = $1 and f.id = $2)
      where t.org_id = $1 and t.id = $3`,
    [actor.orgId, fromId, toId],
  );
  await tx.query(
    `insert into quote_lines (org_id, quote_revision_id, position, supplier_item_ref, description, quantity, unit, unit_price,
                              quoted_line_total, is_alternate, alternate_note, source_ref)
     select org_id, $3, position, supplier_item_ref, description, quantity, unit, unit_price,
            quoted_line_total, is_alternate, alternate_note, source_ref
       from quote_lines where org_id = $1 and quote_revision_id = $2`,
    [actor.orgId, fromId, toId],
  );
  if (!withMatches) return;
  await tx.query(
    `insert into quote_line_matches (org_id, quote_line_id, rfq_line_id, status, conversion_factor, conversion_evidence,
                                     substitution, substitution_decided_by, substitution_note, matched_by)
     select m.org_id, nl.id, m.rfq_line_id, m.status, m.conversion_factor, m.conversion_evidence,
            m.substitution, m.substitution_decided_by, m.substitution_note, $4
       from quote_line_matches m
       join quote_lines ol on ol.org_id = m.org_id and ol.id = m.quote_line_id
       join quote_lines nl on nl.org_id = ol.org_id and nl.quote_revision_id = $3 and nl.position = ol.position
      where m.org_id = $1 and ol.quote_revision_id = $2`,
    [actor.orgId, fromId, toId, actor.userId],
  );
}

/**
 * Records what the supplier replied to the RFQ revision marked sent. A
 * received quote also needs its evidence and opens a quote revision for entry.
 * Nothing here changes a quote that is already reviewed and active.
 */
export async function recordReply(
  store: ObjectStore,
  actor: Actor,
  rfqId: string,
  input: { status: unknown; repliedAt: Date; note?: unknown; evidence?: EvidenceInput; copyPrevious?: boolean },
): Promise<{ replyId: string; quoteId: string | null }> {
  return withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    // Ingestion and quote review take the same order: run lock, then RFQ lock.
    const { rows: [run] } = await tx.query<{ id: string; status: string; rfq_revision_id: string }>(
      `select r.id, r.status, o.rfq_revision_id
         from outbound_messages o
         join rfq_revisions v on v.org_id = o.org_id and v.id = o.rfq_revision_id and v.status = 'marked_sent'
         join sourcing_runs r on r.org_id = o.org_id and r.id = o.run_id
        where o.org_id = $1 and o.rfq_id = $2 and o.provider = 'synthetic' and o.accepted_at is not null
          and r.status in ('dispatching', 'awaiting_quotes', 'recommendation_ready')
        for no key update of r`, [actor.orgId, rfq.id],
    );
    const reply = await insertReply(tx, actor, rfq, input);
    if (run?.rfq_revision_id === reply.rfqRevisionId) {
      const { rowCount } = await tx.query(
        `update sourcing_rfq_tracking t set status = $4, latest_inbound_id = null, latest_reply_id = $5,
                reply_count = reply_count + 1, updated_at = now()
           where t.org_id = $1 and t.run_id = $2 and t.rfq_id = $3
             and (t.latest_reply_id is null or $6 >= (
               select stated_replied_at from rfq_replies where org_id = t.org_id and id = t.latest_reply_id))`,
        [actor.orgId, run.id, rfq.id, reply.status === "received" ? "needs_review" : "no_bid", reply.id, reply.repliedAt],
      );
      if (!rowCount) {
        await tx.query(
          `update sourcing_rfq_tracking set reply_count = reply_count + 1, updated_at = now()
            where org_id = $1 and run_id = $2 and rfq_id = $3`, [actor.orgId, run.id, rfq.id],
        );
      }
    }
    if (run?.rfq_revision_id === reply.rfqRevisionId &&
        (run.status === "awaiting_quotes" || (run.status === "recommendation_ready" && reply.status !== "received"))) {
      await enqueueJob(tx, { orgId: actor.orgId, runId: run.id, kind: "evaluate_sourcing_run", idempotencyKey: "evaluate:reply:" + reply.id });
    }
    if (reply.status !== "received") {
      return { replyId: reply.id, quoteId: null };
    }

    const open = await openQuoteForCapture(tx, actor, rfq.id);
    if (open) {
      throw conflict(`Quote revision ${open.revision_no} is still open. Finish its review, or replace its evidence, before recording another.`);
    }
    const evidence = await captureEvidence(tx, store, actor, rfq, input.evidence ?? {}, null);
    return { replyId: reply.id, quoteId: await insertQuote(tx, actor, rfq, reply, evidence, input.copyPrevious) };
  });
}

async function insertQuote(
  tx: pg.PoolClient, actor: Actor, rfq: RfqRef, reply: { id: string; rfqRevisionId: string },
  evidence: Awaited<ReturnType<typeof captureEvidence>>, copyPrevious = false, automatic = false,
) {
    const { rows: last } = await tx.query(
      `select id, revision_no, rfq_revision_id from quote_revisions where org_id = $1 and rfq_id = $2 order by revision_no desc limit 1`,
      [actor.orgId, rfq.id],
    );
    const revisionNo: number = (last[0]?.revision_no ?? 0) + 1;
    const { rows } = await tx.query(
      `insert into quote_revisions
         (org_id, rfq_id, rfq_revision_id, reply_id, revision_no, source_kind, artifact_id, pasted_excerpt, source_ref, entered_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [actor.orgId, rfq.id, reply.rfqRevisionId, reply.id, revisionNo, evidence.kind, evidence.artifactId, evidence.pastedExcerpt, evidence.sourceRef, actor.userId],
    );
    const quoteId: string = rows[0].id;
    const copied = Boolean(copyPrevious && last[0]);
    if (copied) await copyQuoteContent(tx, actor, last[0].id, quoteId, last[0].rfq_revision_id === reply.rfqRevisionId);
    await recordAudit(tx, automatic ? { orgId: actor.orgId, userId: null } : actor, {
      eventType: "quote.captured",
      entityType: "quote_revision",
      entityId: quoteId,
      projectId: rfq.pkg.project.id,
      packageId: rfq.pkg.id,
      metadata: { rfqId: rfq.id, revisionNo, sourceKind: evidence.kind, artifactId: evidence.artifactId, copiedFromRevisionNo: copied ? last[0].revision_no : null },
    });
    return quoteId;
}

export async function captureCorrelatedReply(actor: Actor, rfqId: string, replyId: string, artifactId: string) {
  if (!isUuid(replyId) || !isUuid(artifactId)) throw notFound("Retained reply evidence");
  return withTx(async (tx) => {
    const rfq = await requireRfq(tx, actor, rfqId);
    await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfq.id]);
    const { rows: [reply] } = await tx.query(
      `select p.rfq_revision_id, a.kind, (${supersededRfqRevision}) as answers_superseded_revision
         from rfq_replies p
         join rfq_revisions v on v.org_id = p.org_id and v.id = p.rfq_revision_id
         join inbound_messages i on i.org_id = p.org_id and i.rfq_reply_id = p.id and i.correlation_status = 'correlated'
         join artifacts a on a.org_id = i.org_id and a.id = $4 and (a.id = i.body_artifact_id or exists (
           select 1 from inbound_attachments t where t.org_id = i.org_id and t.inbound_message_id = i.id and t.artifact_id = a.id))
        where p.org_id = $1 and p.rfq_id = $2 and p.id = $3 and p.status = 'received'`,
      [actor.orgId, rfq.id, replyId, artifactId],
    );
    if (!reply) throw notFound("Retained reply evidence");
    if (reply.answers_superseded_revision) throw conflict("This reply answers a superseded RFQ revision and cannot become a quote.");
    const { rows: [existing] } = await tx.query(
      `select id from quote_revisions where org_id = $1 and rfq_id = $2 and reply_id = $3 order by revision_no desc limit 1`,
      [actor.orgId, rfq.id, replyId],
    );
    if (existing) return { replyId, quoteId: existing.id as string };
    const open = await openQuoteForCapture(tx, actor, rfq.id);
    if (open) throw conflict(`Quote revision ${open.revision_no} is still open. Finish its review before capturing another.`);
    const quoteId = await insertQuote(tx, actor, rfq, { id: replyId, rfqRevisionId: reply.rfq_revision_id }, {
      kind: "artifact", artifactId, pastedExcerpt: null,
      sourceRef: reply.kind === "inbound_email" ? "Retained email body" : "Retained supplier attachment",
    });
    return { replyId, quoteId };
  });
}

export async function materializeInboundQuote(
  tx: pg.PoolClient, actor: Actor, rfqId: string, reply: { id: string; rfqRevisionId: string },
  evidence: { artifactId: string; sourceRef: string }, input: unknown,
): Promise<string | null> {
  const rfq = await requireRfq(tx, actor, rfqId);
  await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, rfq.id]);
  if (reply.rfqRevisionId !== (await sentRevision(tx, actor, rfq.id))?.id) return "stale_rfq_revision";
  const { rows: [newer] } = await tx.query(
    `select 1 from rfq_replies other join rfq_replies current on current.org_id = other.org_id and current.id = $3
      where other.org_id = $1 and other.rfq_id = $2 and other.rfq_revision_id = current.rfq_revision_id
        and (other.stated_replied_at, other.created_at) > (current.stated_replied_at, current.created_at) limit 1`,
    [actor.orgId, rfq.id, reply.id],
  );
  if (newer) return "older_supplier_reply";
  const quoteId = await insertQuote(tx, actor, rfq, reply, { kind: "artifact", pastedExcerpt: null, ...evidence }, false, true);
  const quote = await lockQuote(tx, actor, quoteId, 1, "captured");
  await saveQuoteContent(tx, actor, quote, input, true);
  const view = await loadQuote(tx, actor, quoteId);
  if (view.blockers.length || view.discrepancies.length) return "quote_validation_failed";
  await activateQuote(tx, actor, quote, 0, QUOTE_PARSER_VERSION);
  return null;
}

async function requireQuote(db: Db, actor: Actor, quoteId: string) {
  if (!isUuid(quoteId)) throw notFound("Quote");
  const { rows } = await db.query(`select id, rfq_id from quote_revisions where org_id = $1 and id = $2`, [actor.orgId, quoteId]);
  if (!rows[0]) throw notFound("Quote");
  try {
    return { id: rows[0].id as string, rfq: await requireRfq(db, actor, rows[0].rfq_id) };
  } catch {
    throw notFound("Quote");
  }
}

/** Locks an open quote revision and checks the caller saw its current version. */
async function lockQuote(tx: pg.PoolClient, actor: Actor, quoteId: string, expectedVersion: number, allowed: QuoteStatus) {
  const quote = await requireQuote(tx, actor, quoteId);
  return lockAuthorizedQuote(tx, actor, quote, expectedVersion, allowed);
}

async function lockAuthorizedQuote(
  tx: pg.PoolClient, actor: Actor, quote: Awaited<ReturnType<typeof requireQuote>>, expectedVersion: number, allowed: QuoteStatus,
) {
  // Serialise with review and activation on the parent RFQ.
  await tx.query(`select 1 from rfqs where org_id = $1 and id = $2 for update`, [actor.orgId, quote.rfq.id]);
  const { rows } = await tx.query(
    `select id, revision_no, status, lock_version, rfq_revision_id from quote_revisions where org_id = $1 and id = $2 for update`,
    [actor.orgId, quote.id],
  );
  const row = rows[0];
  if (row.status === "reviewed" || row.status === "superseded") {
    throw conflict("This quote revision has been reviewed and is locked. Record a new revision to change it.");
  }
  if (row.lock_version !== expectedVersion) throw stale("This quote");
  if (row.status !== allowed) {
    throw conflict(row.status === "needs_review" ? "This quote is waiting for review. Reopen it to make changes." : "Send this quote for review first.");
  }
  return { ...quote, row };
}

/** Replaces the evidence of a quote that is still being entered, for example after attaching the wrong file. */
export async function replaceEvidence(store: ObjectStore, actor: Actor, quoteId: string, expectedVersion: number, input: EvidenceInput): Promise<void> {
  await withTx(async (tx) => {
    const quote = await lockQuote(tx, actor, quoteId, expectedVersion, "captured");
    const evidence = await captureEvidence(tx, store, actor, quote.rfq, input, quote.id);
    await tx.query(
      `update quote_revisions set source_kind = $3, artifact_id = $4, pasted_excerpt = $5, source_ref = $6,
              delivery_latest_date = null, delivery_commitment_source = null,
              lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, quote.id, evidence.kind, evidence.artifactId, evidence.pastedExcerpt, evidence.sourceRef],
    );
    await recordAudit(tx, actor, {
      eventType: "quote.evidence_replaced",
      entityType: "quote_revision",
      entityId: quote.id,
      projectId: quote.rfq.pkg.project.id,
      packageId: quote.rfq.pkg.id,
      metadata: { rfqId: quote.rfq.id, sourceKind: evidence.kind, artifactId: evidence.artifactId },
    });
  });
}

/**
 * Validates what the buyer typed from the supplier's quote. Amounts stay
 * decimal strings exactly as entered; nothing is rounded or defaulted to zero.
 */
function parseQuoteInput(input: unknown, requestedIds: Set<string>, savedLineCount: number) {
  const raw = (input ?? {}) as Record<string, unknown>;
  const errors: FieldErrors = {};
  const text = (source: Record<string, unknown>, key: string, max: number, errorKey = key): string | null => {
    const v = clean(source[key]);
    if (v.length > max) errors[errorKey] = `Keep this under ${max} characters`;
    return v === "" ? null : v;
  };
  const date = (key: string): string | null => {
    const v = clean(raw[key]);
    if (v !== "" && !isQuoteDate(v)) errors[key] = "Enter a valid date";
    return v === "" ? null : v;
  };
  const amount = (value: unknown, errorKey: string, what = "the amount"): string | null => {
    const v = clean(value);
    if (v === "") return null;
    if (!isPlainDecimal(v)) {
      errors[errorKey] = `Enter ${what} as a plain number with up to 6 decimals, such as 1250 or 12.5`;
      return null;
    }
    return v;
  };

  const currency = clean(raw.currency) || null;
  if (currency !== null && !(CURRENCIES as readonly string[]).includes(currency)) errors.currency = "Choose a currency from the list";
  const taxBasis = clean(raw.taxBasis) || "unknown";
  if (!Object.hasOwn(TAX_BASES, taxBasis)) errors.taxBasis = "Choose a tax basis from the list";
  const leadTimeTrigger = clean(raw.leadTimeTrigger) || "unknown";
  if (!Object.hasOwn(LEAD_TIME_TRIGGERS, leadTimeTrigger)) errors.leadTimeTrigger = "Choose a starting point from the list";
  const leadRaw = clean(raw.leadTimeDays);
  let leadTimeDays: number | null = null;
  if (leadRaw !== "") {
    if (/^\d{1,4}$/.test(leadRaw)) leadTimeDays = Number(leadRaw);
    else errors.leadTimeDays = "Enter whole days, such as 14";
  }
  const quoteDate = date("quoteDate");
  const validUntil = date("validUntil");
  const deliveryLatestDate = date("deliveryLatestDate");
  const deliveryCommitmentSource = text(raw, "deliveryCommitmentSource", 500);
  if (deliveryLatestDate && !deliveryCommitmentSource) errors.deliveryCommitmentSource = "Say where the supplier commits to this date";
  if (!deliveryLatestDate && deliveryCommitmentSource) errors.deliveryLatestDate = "Enter the date the supplier commits to";
  if (quoteDate && validUntil && !errors.quoteDate && !errors.validUntil && validUntil < quoteDate) {
    errors.validUntil = "The validity date is before the quote date";
  }

  const adjustments = {} as Record<AdjustmentKey, { status: AdjustmentStatus; amount: string | null }>;
  for (const key of ADJUSTMENTS) {
    const status = clean(raw[`${key}Status`]) || "unknown";
    const value = amount(raw[`${key}Amount`], `${key}Amount`);
    if (status === "known") {
      if (value === null) errors[`${key}Amount`] ??= "Enter the amount stated, or 0 if the quote says there is none";
      adjustments[key] = { status, amount: value };
    } else if (status === "unknown" || status === "not_applicable") {
      if (value !== null) errors[`${key}Amount`] = "Choose Amount stated to record an amount";
      adjustments[key] = { status, amount: null };
    } else {
      errors[`${key}Status`] = "Choose from the list";
      adjustments[key] = { status: "unknown", amount: null };
    }
  }

  const rawLines = Array.isArray(raw.lines) ? (raw.lines as unknown[]) : [];
  // Room for every requested line plus extras the supplier added, so a line-for-line answer always fits.
  // Lines copied from an earlier revision always fit too, even if the RFQ now asks for fewer.
  const maxLines = Math.max(requestedIds.size + MAX_EXTRA_QUOTE_LINES, savedLineCount);
  if (rawLines.length > maxLines) errors.lines = `This quote can have at most ${maxLines} lines`;
  const lines = rawLines.slice(0, maxLines).map((line, i) => {
    const at = (field: string) => `lines.${i}.${field}`;
    const l = (line && typeof line === "object" ? line : {}) as Record<string, unknown>;
    const description = text(l, "description", 1000, at("description"));
    if (description === null) errors[at("description")] = "Enter the description as quoted";
    const unit = text(l, "unit", 50, at("unit"));
    if (unit === null) errors[at("unit")] = "Enter the unit";
    const quantity = amount(l.quantity, at("quantity"), "the quantity");
    if (quantity === null) errors[at("quantity")] ??= "Enter the quantity quoted";
    else if (decimalsEqual(quantity, "0")) errors[at("quantity")] = "The quantity must be more than 0";
    const unitPrice = amount(l.unitPrice, at("unitPrice"), "the unit price");
    if (unitPrice === null) errors[at("unitPrice")] ??= "Enter the unit price quoted";

    const matchRaw = clean(l.matchStatus);
    let matchStatus: MatchStatus | null = null;
    if (matchRaw === "matched" || matchRaw === "unmatched" || matchRaw === "ambiguous") matchStatus = matchRaw;
    else if (matchRaw !== "") errors[at("matchStatus")] = "Choose from the list";
    let rfqLineId: string | null = clean(l.rfqLineId) || null;
    if (matchStatus === "matched") {
      if (rfqLineId === null || !requestedIds.has(rfqLineId)) errors[at("rfqLineId")] = "Choose the requested line this answers";
    } else if (matchStatus === "ambiguous") {
      if (rfqLineId !== null && !requestedIds.has(rfqLineId)) errors[at("rfqLineId")] = "Choose a requested line from the list";
    } else {
      rfqLineId = null;
    }
    const matched = matchStatus === "matched";
    const conversionFactor = matched ? amount(l.conversionFactor, at("conversionFactor"), "the conversion") : null;
    if (conversionFactor !== null && decimalsEqual(conversionFactor, "0")) errors[at("conversionFactor")] = "The conversion must be more than 0";
    const conversionEvidence = conversionFactor === null ? null : text(l, "conversionEvidence", 500, at("conversionEvidence"));
    if (conversionFactor !== null && conversionEvidence === null) {
      errors[at("conversionEvidence")] ??= "Say where the conversion comes from, for example the quote or a data sheet";
    }
    const subRaw = matched ? clean(l.substitution) || "none" : "none";
    let substitution: Substitution = "none";
    if (subRaw === "none" || subRaw === "pending" || subRaw === "approved" || subRaw === "rejected") substitution = subRaw;
    else errors[at("substitution")] = "Choose from the list";
    const substitutionDecidedBy = substitution === "none" ? null : text(l, "substitutionDecidedBy", 200, at("substitutionDecidedBy"));
    if ((substitution === "approved" || substitution === "rejected") && substitutionDecidedBy === null) {
      errors[at("substitutionDecidedBy")] ??= "Name who decided. Pier does not judge technical equivalence";
    }
    return {
      supplierItemRef: text(l, "supplierItemRef", 200, at("supplierItemRef")),
      description,
      quantity,
      unit,
      unitPrice,
      quotedLineTotal: amount(l.quotedLineTotal, at("quotedLineTotal"), "the line total"),
      isAlternate: l.isAlternate === true,
      alternateNote: text(l, "alternateNote", 1000, at("alternateNote")),
      sourceRef: text(l, "sourceRef", 200, at("sourceRef")),
      matchStatus,
      rfqLineId,
      conversionFactor,
      conversionEvidence,
      substitution,
      substitutionDecidedBy,
      substitutionNote: substitution === "none" ? null : text(l, "substitutionNote", 1000, at("substitutionNote")),
    };
  });

  const header = {
    supplierQuoteRef: text(raw, "supplierQuoteRef", 200),
    quoteDate,
    validUntil,
    currency,
    taxBasis,
    paymentTerms: text(raw, "paymentTerms", 500),
    deliveryTerms: text(raw, "deliveryTerms", 500),
    adjustments,
    quotedTotal: amount(raw.quotedTotal, "quotedTotal", "the total"),
    leadTimeDays,
    leadTimeTrigger,
    leadTimeSource: text(raw, "leadTimeSource", 500),
    deliveryLatestDate,
    deliveryCommitmentSource,
    remarks: text(raw, "remarks", 2000),
  };
  if (Object.keys(errors).length > 0) throw invalid("Check the highlighted fields", errors);
  return { header, lines };
}

/** Saves the header, lines and matches entered from the supplier's quote. May be incomplete; it is not yet reviewed. */
export async function saveQuoteRevision(actor: Actor, quoteId: string, expectedVersion: number, input: unknown): Promise<void> {
  await withTx(async (tx) => {
    const quote = await lockQuote(tx, actor, quoteId, expectedVersion, "captured");
    await saveQuoteContent(tx, actor, quote, input);
  });
}

async function saveQuoteContent(tx: pg.PoolClient, actor: Actor, quote: Awaited<ReturnType<typeof lockQuote>>, input: unknown, automatic = false) {
    const { rows: requested } = await tx.query(`select id from rfq_lines where org_id = $1 and rfq_revision_id = $2`, [
      actor.orgId,
      quote.row.rfq_revision_id,
    ]);
    const { rows: saved } = await tx.query(`select count(*)::int as n from quote_lines where org_id = $1 and quote_revision_id = $2`, [
      actor.orgId,
      quote.id,
    ]);
    const { header: h, lines } = parseQuoteInput(input, new Set(requested.map((r) => r.id)), saved[0].n);
    const a = h.adjustments;
    await tx.query(
      `update quote_revisions set (${HEADER_COLUMNS}) =
              ($3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22),
              delivery_latest_date = $23, delivery_commitment_source = $24,
              lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [
        actor.orgId, quote.id, h.supplierQuoteRef, h.quoteDate, h.validUntil, h.currency, h.taxBasis, h.paymentTerms, h.deliveryTerms,
        a.freight.status, a.freight.amount, a.tax.status, a.tax.amount, a.fees.status, a.fees.amount, a.discount.status, a.discount.amount,
        h.quotedTotal, h.leadTimeDays, h.leadTimeTrigger, h.leadTimeSource, h.remarks, h.deliveryLatestDate, h.deliveryCommitmentSource,
      ],
    );
    await tx.query(
      `delete from quote_line_matches m using quote_lines l
        where m.org_id = $1 and l.org_id = m.org_id and l.id = m.quote_line_id and l.quote_revision_id = $2`,
      [actor.orgId, quote.id],
    );
    await tx.query(`delete from quote_lines where org_id = $1 and quote_revision_id = $2`, [actor.orgId, quote.id]);
    for (const [i, l] of lines.entries()) {
      const { rows } = await tx.query(
        `insert into quote_lines (org_id, quote_revision_id, position, supplier_item_ref, description, quantity, unit, unit_price,
                                  quoted_line_total, is_alternate, alternate_note, source_ref)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
        [actor.orgId, quote.id, i + 1, l.supplierItemRef, l.description, l.quantity, l.unit, l.unitPrice, l.quotedLineTotal, l.isAlternate, l.alternateNote, l.sourceRef],
      );
      if (l.matchStatus === null) continue;
      await tx.query(
        `insert into quote_line_matches (org_id, quote_line_id, rfq_line_id, status, conversion_factor, conversion_evidence,
                                         substitution, substitution_decided_by, substitution_note, matched_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [actor.orgId, rows[0].id, l.rfqLineId, l.matchStatus, l.conversionFactor, l.conversionEvidence, l.substitution, l.substitutionDecidedBy, l.substitutionNote, actor.userId],
      );
    }
    await recordAudit(tx, automatic ? { orgId: actor.orgId, userId: null } : actor, {
      eventType: "quote.saved",
      entityType: "quote_revision",
      entityId: quote.id,
      projectId: quote.rfq.pkg.project.id,
      packageId: quote.rfq.pkg.id,
      metadata: { rfqId: quote.rfq.id, revisionNo: quote.row.revision_no, lineCount: lines.length },
    });
}

const sameUnit = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const today = () => new Date().toISOString().slice(0, 10);
const ADJUSTMENT_LABELS: Record<AdjustmentKey, string> = { freight: "freight", tax: "tax", fees: "other fees", discount: "discount" };

async function loadQuote(db: Db, actor: Actor, quoteId: string): Promise<QuoteView> {
  const quote = await requireQuote(db, actor, quoteId);
  const { rows } = await db.query(
    `select q.*, q.quote_date::text as quote_date_text, q.valid_until::text as valid_until_text,
            q.delivery_latest_date::text as delivery_latest_date_text,
            v.revision_no as rfq_revision_no, (${supersededRfqRevision}) as answers_superseded_revision, pr.currency as package_currency,
            p.stated_replied_at, p.note as reply_note,
            eu.display_name as entered_by_name, ru.display_name as reviewed_by_name,
            a.original_filename, a.sha256 as artifact_sha256, a.byte_size
       from quote_revisions q
       join rfq_revisions v on v.org_id = q.org_id and v.id = q.rfq_revision_id
       join package_revisions pr on pr.org_id = v.org_id and pr.id = v.package_revision_id
       join rfq_replies p on p.org_id = q.org_id and p.id = q.reply_id
       join users eu on eu.id = q.entered_by
       left join users ru on ru.id = q.reviewed_by
       left join artifacts a on a.org_id = q.org_id and a.id = q.artifact_id
      where q.org_id = $1 and q.id = $2`,
    [actor.orgId, quote.id],
  );
  const q = rows[0];
  const currency: string | null = q.currency;
  const { rows: requestedRows } = await db.query(
    `select id, position, item_ref, description, spec, quantity::text as quantity, unit
       from rfq_lines where org_id = $1 and rfq_revision_id = $2 order by position`,
    [actor.orgId, q.rfq_revision_id],
  );
  const requested: RequestedLine[] = requestedRows.map((r) => ({
    id: r.id,
    position: r.position,
    itemRef: r.item_ref,
    description: r.description,
    spec: r.spec,
    quantity: trimDecimal(r.quantity),
    unit: r.unit,
  }));
  const { rows: lineRows } = await db.query(
    `select l.position, l.supplier_item_ref, l.description, l.quantity::text as quantity, l.unit, l.unit_price::text as unit_price,
            l.quoted_line_total::text as quoted_line_total, l.is_alternate, l.alternate_note, l.source_ref,
            m.status as match_status, m.rfq_line_id, m.conversion_factor::text as conversion_factor, m.conversion_evidence,
            m.substitution, m.substitution_decided_by, m.substitution_note
       from quote_lines l
       left join quote_line_matches m on m.org_id = l.org_id and m.quote_line_id = l.id
      where l.org_id = $1 and l.quote_revision_id = $2 order by l.position`,
    [actor.orgId, quote.id],
  );
  const lines: QuoteLineView[] = lineRows.map((l) => ({
    position: l.position,
    supplierItemRef: l.supplier_item_ref,
    description: l.description,
    quantity: trimDecimal(l.quantity),
    unit: l.unit,
    unitPrice: trimDecimal(l.unit_price),
    quotedLineTotal: l.quoted_line_total === null ? null : trimDecimal(l.quoted_line_total),
    computedLineTotal: extend(l.quantity, l.unit_price, currency),
    isAlternate: l.is_alternate,
    alternateNote: l.alternate_note,
    sourceRef: l.source_ref,
    match: l.match_status
      ? {
          status: l.match_status,
          rfqLineId: l.rfq_line_id,
          conversionFactor: l.conversion_factor === null ? null : trimDecimal(l.conversion_factor),
          conversionEvidence: l.conversion_evidence,
          substitution: l.substitution,
          substitutionDecidedBy: l.substitution_decided_by,
          substitutionNote: l.substitution_note,
        }
      : null,
  }));

  const adjustments = {} as QuoteView["header"]["adjustments"];
  for (const key of ADJUSTMENTS) {
    const amount = q[`${key}_amount`] as string | null;
    adjustments[key] = { status: q[`${key}_status`], amount: amount === null ? null : trimDecimal(amount) };
  }
  const unknownAdjustments = ADJUSTMENTS.filter((k) => adjustments[k].status === "unknown");
  const linesTotal = sumMoney(lines.filter((l) => !l.isAlternate).map((l) => l.computedLineTotal), currency);
  const computed =
    unknownAdjustments.length > 0
      ? null
      : sumMoney(
          [
            linesTotal,
            // Tax that the prices already include is shown but not added a second time.
            ...ADJUSTMENTS.filter((k) => adjustments[k].status === "known" && !(k === "tax" && q.tax_basis === "inclusive")).map((k) => {
              const rounded = roundMoney(adjustments[k].amount!, currency);
              return k === "discount" ? negate(rounded) : rounded;
            }),
          ],
          currency,
        );
  const quotedTotal: string | null = q.quoted_total === null ? null : trimDecimal(q.quoted_total);

  const blockers: string[] = [];
  const discrepancies: string[] = [];
  const warnings: string[] = [];
  const byId = new Map(requested.map((r) => [r.id, r]));
  if (lines.length === 0) blockers.push("Enter at least one quoted line.");
  if (currency === null) blockers.push("Choose the currency the quote is in.");
  const covered = new Map<string, number>();
  for (const l of lines) {
    const label = `Line ${l.position}`;
    const want = l.match?.status === "matched" ? byId.get(l.match.rfqLineId!) : undefined;
    if (!l.match) {
      blockers.push(`${label}: say whether it answers a requested line, was not requested, or is unclear.`);
    } else if (want) {
      if (!l.isAlternate) covered.set(want.id, (covered.get(want.id) ?? 0) + 1);
      const inRequestedUnits = trimDecimal(multiply(l.quantity, l.match.conversionFactor ?? "1"));
      if (!sameUnit(l.unit, want.unit) && l.match.conversionFactor === null) {
        blockers.push(`${label}: quoted per ${l.unit} but requested per ${want.unit}. Enter the conversion and where it comes from, or mark the line unclear.`);
      } else if (!decimalsEqual(inRequestedUnits, want.quantity)) {
        warnings.push(`${label} covers ${inRequestedUnits} ${want.unit} of the ${want.quantity} ${want.unit} requested on line ${want.position}.`);
      }
      if (l.match.substitution === "pending") warnings.push(`${label} is a substitution that has not been decided. It stays out of comparable totals until it is approved.`);
      if (l.match.substitution === "rejected") warnings.push(`${label} is a rejected substitution. It stays out of comparable totals.`);
    } else {
      warnings.push(`${label} is ${l.match.status === "unmatched" ? "not matched to a requested line" : "unclear"}. It stays visible but out of comparable totals.`);
    }
    if (l.quotedLineTotal !== null && !decimalsEqual(l.quotedLineTotal, l.computedLineTotal)) {
      discrepancies.push(`${label}: the quote states ${l.quotedLineTotal}, but ${l.quantity} × ${l.unitPrice} is ${l.computedLineTotal}.`);
    }
  }
  for (const want of requested) {
    const n = covered.get(want.id) ?? 0;
    if (n === 0 && lines.length > 0) warnings.push(`Requested line ${want.position} (${want.description}) has no matched quote line.`);
    if (n > 1) warnings.push(`Requested line ${want.position} is answered by ${n} quote lines. Split coverage stays out of comparable totals.`);
  }
  if (quotedTotal !== null && computed !== null && !decimalsEqual(quotedTotal, computed)) {
    discrepancies.push(`The quote states a total of ${quotedTotal}, but its lines and stated adjustments add up to ${computed}.`);
  }
  if (currency !== null && q.package_currency !== null && currency !== q.package_currency) {
    warnings.push(`The quote is in ${currency} but the package is in ${q.package_currency}. Pier does not convert currencies, so it cannot be compared.`);
  }
  if (unknownAdjustments.length > 0) {
    warnings.push(`Not stated: ${unknownAdjustments.map((k) => ADJUSTMENT_LABELS[k]).join(", ")}. Unknown amounts are not treated as zero, so there is no landed total.`);
  }
  if (q.valid_until_text === null) warnings.push("No validity date is recorded.");
  else if (q.valid_until_text < today()) warnings.push(`The quote expired on ${q.valid_until_text}.`);
  if (q.lead_time_days === null) warnings.push("No lead time is recorded.");
  else if (q.lead_time_trigger === "unknown") warnings.push("The lead time has no stated starting point, so no delivery date can be derived from it.");

  return {
    id: quote.id,
    rfq: { id: quote.rfq.id, reference: quote.rfq.reference, supplierName: quote.rfq.supplier.name, revisionNo: q.rfq_revision_no },
    pkg: quote.rfq.pkg,
    packageCurrency: q.package_currency,
    revisionNo: q.revision_no,
    status: q.status,
    isActive: q.is_active,
    answersSupersededRevision: q.answers_superseded_revision,
    lockVersion: q.lock_version,
    header: {
      supplierQuoteRef: q.supplier_quote_ref,
      quoteDate: q.quote_date_text,
      validUntil: q.valid_until_text,
      currency,
      taxBasis: q.tax_basis,
      paymentTerms: q.payment_terms,
      deliveryTerms: q.delivery_terms,
      adjustments,
      quotedTotal,
      leadTimeDays: q.lead_time_days,
      leadTimeTrigger: q.lead_time_trigger,
      leadTimeSource: q.lead_time_source,
      deliveryLatestDate: q.delivery_latest_date_text,
      deliveryCommitmentSource: q.delivery_commitment_source,
      remarks: q.remarks,
    },
    source: {
      kind: q.source_kind,
      artifact: q.artifact_id
        ? { id: q.artifact_id, filename: q.original_filename, sha256: q.artifact_sha256, byteSize: Number(q.byte_size) }
        : null,
      pastedExcerpt: q.pasted_excerpt,
      sourceRef: q.source_ref,
    },
    reply: { statedRepliedAt: q.stated_replied_at, note: q.reply_note },
    lines,
    requested,
    totals: { lines: linesTotal, computed, unknownAdjustments },
    blockers,
    discrepancies,
    warnings,
    enteredByName: q.entered_by_name,
    reviewedByName: q.automatic_parser ? "Pier (validated extraction)" : q.reviewed_by_name,
    reviewedAt: q.reviewed_at,
    revisions: await quoteSummaries(db, actor, quote.rfq.id),
  };
}

export async function getQuoteView(actor: Actor, quoteId: string): Promise<QuoteView> {
  return loadQuote(getPool(), actor, quoteId);
}

async function setStatus(tx: pg.PoolClient, actor: Actor, quote: Awaited<ReturnType<typeof lockQuote>>, status: QuoteStatus, eventType: string) {
  await tx.query(
    `update quote_revisions set status = $3, lock_version = lock_version + 1, updated_at = now() where org_id = $1 and id = $2`,
    [actor.orgId, quote.id, status],
  );
  await recordAudit(tx, actor, {
    eventType,
    entityType: "quote_revision",
    entityId: quote.id,
    projectId: quote.rfq.pkg.project.id,
    packageId: quote.rfq.pkg.id,
    metadata: { rfqId: quote.rfq.id, revisionNo: quote.row.revision_no },
  });
}

/** Entry is complete: the quote waits for review and can no longer be edited unless reopened. */
export async function submitQuoteForReview(actor: Actor, quoteId: string, expectedVersion: number): Promise<void> {
  await withTx(async (tx) => {
    const quote = await lockQuote(tx, actor, quoteId, expectedVersion, "captured");
    const view = await loadQuote(tx, actor, quote.id);
    if (view.blockers.length > 0) throw invalid(`This quote is not ready for review. ${view.blockers[0]}`);
    await setStatus(tx, actor, quote, "needs_review", "quote.submitted_for_review");
  });
}

export async function reopenQuote(actor: Actor, quoteId: string, expectedVersion: number): Promise<void> {
  await withTx(async (tx) => {
    const quote = await lockQuote(tx, actor, quoteId, expectedVersion, "needs_review");
    await setStatus(tx, actor, quote, "captured", "quote.reopened");
  });
}

/**
 * The buyer confirms the entered values against the evidence. In one
 * transaction this revision becomes the RFQ's single active quote and the
 * previously active one is superseded; both are immutable from here on.
 */
export async function reviewQuote(
  actor: Actor,
  quoteId: string,
  expectedVersion: number,
  input: { confirmed: boolean; discrepanciesAcknowledged: boolean },
): Promise<void> {
  await withTx(async (tx) => {
    const authorized = await requireQuote(tx, actor, quoteId);
    // Ingestion takes the run lock before the RFQ lock.
    const { rows: [run] } = await tx.query<{ id: string; status: string }>(
      `select r.id, r.status
         from quote_revisions q
         join outbound_messages o on o.org_id = q.org_id and o.rfq_revision_id = q.rfq_revision_id
           and o.rfq_id = q.rfq_id
         join sourcing_runs r on r.org_id = o.org_id and r.id = o.run_id
        where q.org_id = $1 and q.id = $2 and o.provider = 'synthetic' and o.accepted_at is not null
          and r.status in ('dispatching', 'awaiting_quotes', 'recommendation_ready')
        for no key update of r`, [actor.orgId, authorized.id],
    );
    const quote = await lockAuthorizedQuote(tx, actor, authorized, expectedVersion, "needs_review");
    const view = await loadQuote(tx, actor, quote.id);
    if (view.blockers.length > 0) throw invalid(`This quote is not ready for review. ${view.blockers[0]}`);
    const errors: FieldErrors = {};
    if (!input.confirmed) errors.confirmed = "Confirm that you checked the values against the evidence";
    if (view.discrepancies.length > 0 && !input.discrepanciesAcknowledged) {
      errors.discrepanciesAcknowledged = "Confirm that you have seen the differences between quoted and computed amounts";
    }
    if (Object.keys(errors).length > 0) throw invalid("Confirm the review", errors);
    await activateQuote(tx, actor, quote, view.discrepancies.length);
    if (run && (run.status === "awaiting_quotes" || run.status === "recommendation_ready")) {
      await enqueueJob(tx, { orgId: actor.orgId, runId: run.id, kind: "evaluate_sourcing_run", idempotencyKey: "evaluate:quote:" + quote.id });
    }
  });
}

async function activateQuote(
  tx: pg.PoolClient, actor: Actor, quote: Awaited<ReturnType<typeof lockQuote>>, discrepanciesAcknowledged: number,
  automaticParser: string | null = null,
) {
    const { rows: [supersededRfq] } = await tx.query(
      `select 1 from quote_revisions q
        join rfq_revisions v on v.org_id = q.org_id and v.id = q.rfq_revision_id
        join inbound_messages i on i.org_id = q.org_id and i.rfq_reply_id = q.reply_id and i.correlation_status = 'correlated'
       where q.org_id = $1 and q.id = $2 and ${supersededRfqRevision}`,
      [actor.orgId, quote.id],
    );
    if (supersededRfq) throw conflict("This quote answers a superseded RFQ revision and cannot be used for comparison.");
    const { rows: [previous] } = await tx.query(
      `with active as (
         select q.id, exists (
           select 1 from quote_revisions draft
            join rfq_replies incoming_reply on incoming_reply.org_id = draft.org_id and incoming_reply.id = draft.reply_id
            join inbound_messages i on i.org_id = incoming_reply.org_id and i.rfq_reply_id = incoming_reply.id
              and i.correlation_status = 'correlated'
            join rfq_replies active_reply on active_reply.org_id = q.org_id and active_reply.id = q.reply_id
           where draft.org_id = q.org_id and draft.id = $3
             and draft.rfq_revision_id = q.rfq_revision_id
             and (active_reply.stated_replied_at, active_reply.created_at) >
                 (incoming_reply.stated_replied_at, incoming_reply.created_at)
         ) as is_newer
          from quote_revisions q where q.org_id = $1 and q.rfq_id = $2 and q.is_active
       ), superseded as (
         update quote_revisions q set status = 'superseded', is_active = false, updated_at = now()
          from active a where q.id = a.id and not a.is_newer returning q.id, q.revision_no
       )
       select a.is_newer, s.revision_no from active a left join superseded s on s.id = a.id`,
      [actor.orgId, quote.rfq.id, quote.id],
    );
    if (previous?.is_newer) throw conflict("This quote is stale: a newer supplier quote is already active. The newer quote remains active for comparison.");
    await tx.query(
      `update quote_revisions set status = 'reviewed', is_active = true, reviewed_by = $3, reviewed_at = now(),
              automatic_parser = $4, lock_version = lock_version + 1, updated_at = now()
        where org_id = $1 and id = $2`,
      [actor.orgId, quote.id, automaticParser ? null : actor.userId, automaticParser],
    );
    await tx.query(
      `update sourcing_rfq_tracking t set status = 'quote_received', updated_at = now()
         from quote_revisions q
        where t.org_id = $1 and q.org_id = t.org_id and q.id = $2 and t.rfq_id = q.rfq_id
          and t.latest_reply_id = q.reply_id and t.status = 'needs_review'`,
      [actor.orgId, quote.id],
    );
    await recordAudit(tx, automaticParser ? { orgId: actor.orgId, userId: null } : actor, {
      eventType: automaticParser ? "quote.extraction_validated" : "quote.reviewed",
      entityType: "quote_revision",
      entityId: quote.id,
      projectId: quote.rfq.pkg.project.id,
      packageId: quote.rfq.pkg.id,
      metadata: {
        rfqId: quote.rfq.id,
        revisionNo: quote.row.revision_no,
        supersededRevisionNo: previous?.revision_no ?? null,
        discrepanciesAcknowledged,
        ...(automaticParser && { actorKind: "system", parserVersion: automaticParser }),
      },
    });
}
