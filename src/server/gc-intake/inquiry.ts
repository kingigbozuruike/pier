import { randomUUID } from "node:crypto";
import type pg from "pg";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { withTx } from "../db/pool";
import { conflict, invalid, stale } from "../errors";
import type { MailEnvelope, Mailbox, SendOutcome } from "../mail/adapter";
import { SyntheticMailAdapter } from "../mail/synthetic";
import { lockSourcingMailbox, mailboxIdentity, mayUseMailbox } from "../sourcing/approval";
import { canonicalHash } from "../sourcing/canonical";
import type { IntakeProposal } from "./proposal";
import { returnByDate } from "./reply-clock";
import { packageLabel } from "./workspace-summary";
import { getIntakeReview, lockIntakeWrites, requireFixtureOperator, type IntakeReview } from "./service";

const counterpart = { name: "Fictional trade desk", email: "estimating@steel-trade.example.invalid" } as const;

export interface InquiryEnvelope {
  purpose: "synthetic_availability";
  sender: ReturnType<typeof mailboxIdentity>;
  recipient: typeof counterpart;
  subject: string;
  bodyText: string;
  /** ISO calendar date the counterpart is asked to reply by; part of the approved digest. */
  returnBy: string;
  attachments: [];
  projectId: string;
  source: { intakeId: string; proposalSha256: string };
  scope: IntakeProposal["packages"];
}

export type InquiryStatus = "queued" | "sending" | "provider_accepted" | "invalidated" | "bounced" | "failed" | "uncertain";
type TerminalOutcome = SendOutcome | { status: "invalidated"; reason: string };

interface OutboxRow {
  id: string;
  intake_id: string;
  project_id: string;
  mailbox_id: string;
  source_sha256: string;
  envelope: InquiryEnvelope;
  approval_sha256: string;
  approved_by: string;
  approved_at: Date;
  status: InquiryStatus;
  attempt_id: string | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  outcome_reason: string | null;
  finished_at: Date | null;
}

type Draft = { envelope: InquiryEnvelope; sha256: string; mailbox: Mailbox };
type DraftResult = { draft: Draft; unavailable: null } | { draft: null; unavailable: string };
const unavailable = (reason: string): DraftResult => ({ draft: null, unavailable: reason });

async function currentDraft(tx: pg.PoolClient, actor: Actor, review: IntakeReview): Promise<DraftResult> {
  const projectId = review.decision?.projectId;
  if (!projectId || review.revision.issue) return unavailable("A valid intake must have a recorded project decision first.");
  if (review.revision.supersededByIntakeId) return unavailable("A newer source revision was received. Review it before approving an inquiry.");
  await requireProject(tx, actor, projectId);
  const { mailbox } = await lockSourcingMailbox(tx, actor.orgId, review.mailboxId);
  if (!mayUseMailbox(mailbox) || !mailbox.address.endsWith(".invalid") || mailbox.liveSendEnabled) {
    return unavailable("An enabled fictional synthetic mailbox is required.");
  }
  const scope = review.proposal.packages;
  if (!scope.length) return unavailable("The synthetic inquiry requires at least one provisional package.");
  // Sheet cells are untrusted text: keep them on one line and inside the header limit before they reach a message.
  const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  const scopeText = scope.map((item) => item.scope.state === "found" ? oneLine(item.scope.value) : packageLabel(item.code))
    .filter(Boolean);
  if (!scopeText.length) return unavailable("The synthetic inquiry requires at least one readable package scope.");
  const scopeNames = scopeText.join(", ").slice(0, 400);
  const returnBy = returnByDate(review.receivedAt);
  const envelope: InquiryEnvelope = {
    purpose: "synthetic_availability",
    sender: mailboxIdentity(mailbox),
    recipient: { ...counterpart },
    subject: `Synthetic availability inquiry: ${scopeNames}`.slice(0, 180),
    bodyText: `Fictional test inquiry only. Can you share preliminary lead times for ${scopeNames}? `
      + "Please distinguish indicative estimates from commitments, state what starts each lead time, "
      + "and flag any missing design information. This is not an RFQ, order or authorization to proceed. "
      + `Please reply by ${returnBy}, or say if you cannot respond by then.`,
    returnBy,
    attachments: [],
    projectId,
    source: { intakeId: review.id, proposalSha256: review.proposalSha256 },
    scope,
  };
  return { draft: { envelope, sha256: canonicalHash(envelope), mailbox }, unavailable: null };
}

async function unresolvedAttempt(tx: pg.PoolClient, actor: Actor, review: IntakeReview) {
  const { rowCount } = await tx.query(
    `select 1 from gc_inquiry_outbox o
       join gc_intakes i on i.org_id = o.org_id and i.id = o.intake_id
      where o.org_id = $1 and o.mailbox_id = $2 and i.provider_thread_id = $3
        and o.status in ('sending', 'uncertain')`,
    [actor.orgId, review.mailboxId, review.providerThreadId],
  );
  return !!rowCount;
}

async function findOutbox(tx: pg.PoolClient, actor: Actor, intakeId: string) {
  const { rows } = await tx.query<OutboxRow & { approved_by_name: string }>(
    `select o.*, u.display_name as approved_by_name from gc_inquiry_outbox o join users u on u.id = o.approved_by
      where o.org_id = $1 and o.intake_id = $2`, [actor.orgId, intakeId],
  );
  return rows[0];
}

const blockedByAttempt = "An earlier inquiry on this thread is in progress or its delivery is unknown. Do not resend.";

export async function getInquiryReview(actor: Actor, intakeId: string) {
  return withTx(async (tx) => {
    const source = await getIntakeReview(actor, intakeId, tx);
    const outbox = await findOutbox(tx, actor, source.id);
    const result = outbox ? { draft: null, unavailable: null }
      : await unresolvedAttempt(tx, actor, source) ? unavailable(blockedByAttempt)
      : await currentDraft(tx, actor, source);
    const status: InquiryStatus | "draft" | "blocked" = outbox?.status ?? (result.draft ? "draft" : "blocked");
    return { source, envelope: outbox?.envelope ?? result.draft?.envelope ?? null,
      sha256: outbox?.approval_sha256 ?? result.draft?.sha256 ?? null,
      status, reason: outbox?.outcome_reason ?? (status === "queued" && source.revision.supersededByIntakeId
        ? "A newer source was received. The worker will invalidate this approval before dispatch." : result.unavailable),
      approvedBy: outbox?.approved_by_name ?? null, approvedAt: outbox?.approved_at ?? null,
      finishedAt: outbox?.finished_at ?? null, messageId: outbox?.provider_message_id ?? null,
      receipt: outbox?.status === "provider_accepted" && outbox.provider_message_id && outbox.provider_thread_id
        ? { inquiryId: outbox.id, mailboxId: outbox.mailbox_id, messageId: outbox.provider_message_id, threadId: outbox.provider_thread_id } : null };
  });
}

export async function approveInquiry(actor: Actor, intakeId: string, expectedSha256: string) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw invalid("Review the exact inquiry before approving it.");
  return withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const source = await getIntakeReview(actor, intakeId, tx);
    const outbox = await findOutbox(tx, actor, source.id);
    if (outbox) {
      if (outbox.approval_sha256 !== expectedSha256) throw stale("Inquiry");
      return outbox.id;
    }
    if (await unresolvedAttempt(tx, actor, source)) throw conflict(blockedByAttempt);
    const { draft, unavailable: reason } = await currentDraft(tx, actor, source);
    if (!draft) throw conflict(reason);
    if (draft.sha256 !== expectedSha256) throw stale("Inquiry");
    const { rows } = await tx.query<{ id: string }>(
      `insert into gc_inquiry_outbox
         (org_id, intake_id, project_id, mailbox_id, source_sha256, envelope, approval_sha256, approved_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [actor.orgId, source.id, draft.envelope.projectId, source.mailboxId, source.proposalSha256, draft.envelope, draft.sha256, actor.userId],
    );
    const id = rows[0]!.id;
    await recordAudit(tx, actor, { eventType: "gc_inquiry.approved", entityType: "gc_inquiry", entityId: id,
      projectId: draft.envelope.projectId, metadata: { intakeId: source.id, approvalSha256: draft.sha256 } });
    return id;
  });
}

const uncertain = (reason: string): TerminalOutcome => ({ status: "uncertain", reason });

async function finish(tx: pg.PoolClient, actor: Actor, row: OutboxRow, outcome: TerminalOutcome) {
  const accepted = outcome.status === "provider_accepted";
  await tx.query(
    `update gc_inquiry_outbox
        set status = $3, finished_at = now(), lease_until = null, provider_message_id = $4,
            provider_thread_id = $5, outcome_reason = $6
      where org_id = $1 and id = $2`,
    [actor.orgId, row.id, outcome.status, accepted ? outcome.messageId : null, accepted ? outcome.threadId : null,
      accepted ? null : outcome.reason.slice(0, 500)],
  );
  await recordAudit(tx, actor, { eventType: `gc_inquiry.${outcome.status}`, entityType: "gc_inquiry", entityId: row.id,
    projectId: row.project_id, metadata: { intakeId: row.intake_id, approvalSha256: row.approval_sha256 } });
  return { id: row.id, status: outcome.status };
}

export async function dispatchNextInquiry(actor: Actor, adapter = new SyntheticMailAdapter<MailEnvelope>()) {
  const claim = await withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const { rows: [row] } = await tx.query<OutboxRow>(
      `select * from gc_inquiry_outbox where org_id = $1
        and (status = 'queued' or (status = 'sending' and lease_until <= clock_timestamp()))
        order by (status = 'sending') desc, approved_at, id limit 1 for update`, [actor.orgId],
    );
    if (!row) return null;
    if (row.status === "sending") {
      return { result: await finish(tx, actor, row, uncertain("A previous send attempt did not record its result. Do not resend.")) };
    }
    const attempt = randomUUID();
    await tx.query(
      `update gc_inquiry_outbox set status = 'sending', attempt_id = $3, lease_until = clock_timestamp() + interval '2 minutes'
        where org_id = $1 and id = $2`, [actor.orgId, row.id, attempt],
    );
    return { id: row.id, attempt };
  });
  if (!claim) return null;
  if (claim.result) return claim.result;

  return withTx(async (tx) => {
    await requireFixtureOperator(tx, actor);
    await lockIntakeWrites(tx, actor);
    const { rows: [row] } = await tx.query<OutboxRow>(
      `select * from gc_inquiry_outbox
        where org_id = $1 and id = $2 and attempt_id = $3 and status = 'sending' and lease_until > clock_timestamp() for update`,
      [actor.orgId, claim.id, claim.attempt],
    );
    if (!row) return null;
    const source = await getIntakeReview(actor, row.intake_id, tx);
    const { draft, unavailable: reason } = await currentDraft(tx, actor, source);
    const approver = await tx.query(
      `select 1 from memberships m join users u on u.id = m.user_id
        where m.org_id = $1 and m.user_id = $2 and m.role = 'admin' and u.is_synthetic for share of m,u`,
      [actor.orgId, row.approved_by],
    );
    if (!draft || !approver.rowCount || draft.sha256 !== row.approval_sha256
      || canonicalHash(row.envelope) !== row.approval_sha256 || row.envelope.recipient.email !== counterpart.email
      || row.mailbox_id !== draft.mailbox.id || row.project_id !== draft.envelope.projectId
      || row.source_sha256 !== source.proposalSha256) {
      return finish(tx, actor, row, { status: "invalidated", reason: reason ?? "The approval no longer matches the authorized inquiry." });
    }
    let outcome: TerminalOutcome;
    try {
      outcome = await adapter.send({
        mailbox: draft.mailbox, idempotencyKey: `gc-inquiry:${row.id}`, recipientName: row.envelope.recipient.name,
        recipientEmail: row.envelope.recipient.email, subject: row.envelope.subject, bodyText: row.envelope.bodyText,
      });
    } catch {
      outcome = uncertain("The synthetic adapter did not provide a definitive result. Do not resend.");
    }
    return finish(tx, actor, row, outcome);
  });
}
