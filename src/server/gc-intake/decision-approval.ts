import { z } from "zod";
import { requireProject } from "../access";
import type { Actor } from "../actor";
import { recordAudit } from "../audit";
import { isUuid, withTx, type Db } from "../db/pool";
import { conflict, invalid, notFound } from "../errors";
import { canonicalHash } from "../sourcing/canonical";

const text = z.string().trim().min(1).max(1000);
const subject = z.string().trim().min(1).max(200).refine((value) => !/[\r\n]/.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const lock = (db: Db, actor: Actor) =>
  db.query("select pg_advisory_xact_lock(hashtext('gc_intake'), hashtext($1))", [actor.orgId]);

interface Participant {
  id: string; inquiry_id: string; inquiry_sha256: string;
  recipient: { name: string; email: string };
}
interface CurrentForecast {
  baseline_id: string; inquiry_id: string; revision_id: string; reply_sha256: string;
}
interface Draft {
  id: string; baseline_id: string; forecast_revision_id: string; participant_id: string;
  owner_id: string; payload: unknown; payload_sha256: string;
}

async function requireApprover(db: Db, actor: Actor) {
  const { rowCount } = await db.query(
    "select 1 from memberships where org_id=$1 and user_id=$2 and role='admin'", [actor.orgId, actor.userId]);
  if (actor.role !== "admin" || !rowCount) throw notFound("Authorized approver");
}

async function ownerIsEligible(db: Db, actor: Actor, projectId: string, ownerId: string) {
  const { rowCount } = await db.query(
    `select 1 from memberships m where m.org_id=$1 and m.user_id=$2 and
     (m.role='admin' or exists (select 1 from project_members p where p.org_id=m.org_id and p.user_id=m.user_id and p.project_id=$3))`,
    [actor.orgId, ownerId, projectId]);
  return !!rowCount;
}

async function approvedInquiry(db: Db, actor: Actor, projectId: string, inquiryId: string) {
  const { rows: [row] } = await db.query<{ envelope: { recipient: { name: string; email: string }; purpose: string; projectId: string };
    approval_sha256: string }>(
    `select o.envelope,o.approval_sha256 from gc_inquiry_outbox o
       join gc_intakes i on i.org_id=o.org_id and i.id=o.intake_id
       join gc_intake_decisions d on d.org_id=o.org_id and d.intake_id=o.intake_id and d.project_id=o.project_id
      where o.org_id=$1 and o.project_id=$2 and o.id=$3 and o.status='provider_accepted'
        and i.source='synthetic_fixture_v1' and i.proposal_sha256=o.source_sha256
        and not exists (select 1 from gc_intakes n where n.org_id=i.org_id and n.prior_intake_id=i.id and n.revision_issue is null)`,
    [actor.orgId, projectId, inquiryId],
  );
  const recipient = z.strictObject({ name: text, email: z.email().refine((email) => email.endsWith(".invalid")) })
    .safeParse(row?.envelope?.recipient);
  if (!row || !recipient.success || row.envelope.purpose !== "synthetic_availability"
    || row.envelope.projectId !== projectId || canonicalHash(row.envelope) !== row.approval_sha256) {
    throw conflict("Approved synthetic inquiry is unavailable or stale");
  }
  return { recipient: recipient.data, sha256: row.approval_sha256 };
}

async function currentForecast(db: Db, actor: Actor, projectId: string, baselineId: string): Promise<CurrentForecast> {
  const { rows: [row] } = await db.query<CurrentForecast>(
    `select b.id as baseline_id,b.inquiry_id,r.id as revision_id,r.reply_sha256
       from gc_forecast_baselines b join gc_forecast_revisions r on r.org_id=b.org_id and r.baseline_id=b.id
       join gc_trade_replies reply on reply.org_id=r.org_id and reply.id=r.reply_id
      where b.org_id=$1 and b.project_id=$2 and b.id=$3
        and not exists (select 1 from gc_forecast_revisions n where n.org_id=r.org_id and n.baseline_id=r.baseline_id and n.prior_revision_id=r.id)
        and not exists (select 1 from gc_trade_replies n where n.org_id=reply.org_id and n.prior_reply_id=reply.id)`,
    [actor.orgId, projectId, baselineId],
  );
  if (!row) throw conflict("Current accepted forecast is unavailable or stale");
  return row;
}

async function participant(db: Db, actor: Actor, projectId: string, id: string): Promise<Participant> {
  const { rows: [row] } = await db.query<Participant>(
    "select id,inquiry_id,inquiry_sha256,recipient from gc_followup_participants where org_id=$1 and project_id=$2 and id=$3",
    [actor.orgId, projectId, id],
  );
  if (!row) throw notFound("Test participant");
  const current = await approvedInquiry(db, actor, projectId, row.inquiry_id);
  if (current.sha256 !== row.inquiry_sha256 || canonicalHash(current.recipient) !== canonicalHash(row.recipient))
    throw conflict("Test participant is stale");
  return row;
}

export async function authorizeSyntheticFollowupParticipant(actor: Actor, projectId: string, inquiryId: string, expectedSha256: string) {
  if (!isUuid(inquiryId) || !digest.safeParse(expectedSha256).success) throw invalid("Invalid inquiry approval");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireApprover(db, actor);
    await lock(db, actor);
    const approved = await approvedInquiry(db, actor, projectId, inquiryId);
    if (approved.sha256 !== expectedSha256) throw conflict("Inquiry approval changed");
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_followup_participants (org_id,project_id,inquiry_id,inquiry_sha256,recipient,authorized_by)
       values ($1,$2,$3,$4,$5,$6) on conflict do nothing returning id`,
      [actor.orgId, projectId, inquiryId, approved.sha256, approved.recipient, actor.userId]);
    if (!rows[0]) throw conflict("Test participant already authorized");
    await recordAudit(db, actor, { eventType: "gc_followup.test_participant_authorized", entityType: "gc_followup_participant",
      entityId: rows[0].id, projectId, metadata: { inquiryId, inquirySha256: approved.sha256 } });
    return rows[0];
  });
}

export async function createDecisionDraft(actor: Actor, projectId: string, baselineId: string, input: {
  forecastRevisionId: string; priorDraftId: string | null; participantId: string; ownerId: string;
  selection: string; objective: string; subject: string; body: string;
}) {
  if (![baselineId, input.forecastRevisionId, input.participantId, input.ownerId].every(isUuid)
    || (input.priorDraftId !== null && !isUuid(input.priorDraftId))) throw invalid("Invalid decision identifiers");
  const parsed = z.strictObject({ selection: text, objective: text, subject, body: z.string().trim().min(1).max(5000) })
    .safeParse({ selection: input.selection, objective: input.objective, subject: input.subject, body: input.body });
  if (!parsed.success) throw invalid("Invalid decision content");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await lock(db, actor);
    const current = await currentForecast(db, actor, projectId, baselineId);
    if (current.revision_id !== input.forecastRevisionId) throw conflict("Forecast revision changed");
    const target = await participant(db, actor, projectId, input.participantId);
    if (target.inquiry_id !== current.inquiry_id) throw conflict("Participant does not belong to this inquiry");
    if (!await ownerIsEligible(db, actor, projectId, input.ownerId)) throw notFound("Project owner");
    const { rows: [prior] } = await db.query<{ id: string; payload_sha256: string }>(
      `select d.id,d.payload_sha256 from gc_decision_drafts d where d.org_id=$1 and d.baseline_id=$2 and not exists
       (select 1 from gc_decision_drafts n where n.org_id=d.org_id and n.baseline_id=d.baseline_id and n.prior_draft_id=d.id)`,
      [actor.orgId, baselineId]);
    if ((prior?.id ?? null) !== input.priorDraftId) throw conflict("Decision draft changed");
    const payload = { mode: "synthetic_test_only", projectId, baselineId, forecastRevisionId: current.revision_id,
      replySha256: current.reply_sha256, participantId: target.id, participant: target.recipient,
      inquirySha256: target.inquiry_sha256, ownerId: input.ownerId, ...parsed.data, attachments: [] };
    const sha256 = canonicalHash(payload);
    if (sha256 === prior?.payload_sha256) throw conflict("Decision draft is unchanged");
    const { rows } = await db.query<{ id: string }>(
      `insert into gc_decision_drafts (org_id,project_id,baseline_id,forecast_revision_id,prior_draft_id,participant_id,owner_id,payload,payload_sha256,created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing returning id`,
      [actor.orgId, projectId, baselineId, current.revision_id, prior?.id ?? null, target.id, input.ownerId, payload, sha256, actor.userId]);
    if (!rows[0]) throw conflict("Decision draft changed");
    await recordAudit(db, actor, { eventType: "gc_decision.drafted", entityType: "gc_decision_draft", entityId: rows[0].id,
      projectId, metadata: { baselineId, forecastRevisionId: current.revision_id, payloadSha256: sha256 } });
    return { id: rows[0].id, payload, sha256 };
  });
}

export async function approveDecisionDraft(actor: Actor, projectId: string, baselineId: string, draftId: string, expectedSha256: string) {
  if (![baselineId, draftId].every(isUuid) || !digest.safeParse(expectedSha256).success) throw invalid("Invalid decision approval");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await requireApprover(db, actor);
    await lock(db, actor);
    const current = await currentForecast(db, actor, projectId, baselineId);
    const { rows: [draft] } = await db.query<Draft>(
      `select d.* from gc_decision_drafts d where d.org_id=$1 and d.project_id=$2 and d.baseline_id=$3 and d.id=$4
       and not exists (select 1 from gc_decision_drafts n where n.org_id=d.org_id and n.baseline_id=d.baseline_id and n.prior_draft_id=d.id)`,
      [actor.orgId, projectId, baselineId, draftId]);
    if (!draft || draft.forecast_revision_id !== current.revision_id) throw conflict("Decision draft or forecast is stale");
    const target = await participant(db, actor, projectId, draft.participant_id);
    if (target.inquiry_id !== current.inquiry_id || expectedSha256 !== draft.payload_sha256
      || canonicalHash(draft.payload) !== draft.payload_sha256 || !await ownerIsEligible(db, actor, projectId, draft.owner_id))
      throw conflict("Decision payload or owner changed");
    const { rowCount } = await db.query(
      `insert into gc_decision_approvals (org_id,baseline_id,draft_id,payload_sha256,approved_by)
       values ($1,$2,$3,$4,$5) on conflict do nothing`,
      [actor.orgId, baselineId, draft.id, expectedSha256, actor.userId]);
    if (!rowCount) throw conflict("Decision already approved");
    await recordAudit(db, actor, { eventType: "gc_decision.approved", entityType: "gc_decision_draft", entityId: draft.id,
      projectId, metadata: { baselineId, payloadSha256: expectedSha256, mode: "synthetic_test_only" } });
    return { draftId, sha256: expectedSha256, mode: "synthetic_test_only" as const };
  });
}

export async function readDecisionDraft(db: Db, actor: Actor, projectId: string, baselineId: string, draftId: string) {
  const { rows: [draft] } = await db.query<Draft & { has_successor: boolean; approved: boolean }>(
    `select d.*,exists(select 1 from gc_decision_drafts n where n.org_id=d.org_id and n.baseline_id=d.baseline_id and n.prior_draft_id=d.id) as has_successor,
      exists(select 1 from gc_decision_approvals a where a.org_id=d.org_id and a.baseline_id=d.baseline_id and a.draft_id=d.id and a.payload_sha256=d.payload_sha256) as approved
     from gc_decision_drafts d where d.org_id=$1 and d.project_id=$2 and d.baseline_id=$3 and d.id=$4`,
    [actor.orgId, projectId, baselineId, draftId]);
  if (!draft) throw notFound("Decision draft");
  let current = false;
  try {
    const forecast = await currentForecast(db, actor, projectId, baselineId);
    const target = await participant(db, actor, projectId, draft.participant_id);
    current = !draft.has_successor && forecast.revision_id === draft.forecast_revision_id
      && target.inquiry_id === forecast.inquiry_id && canonicalHash(draft.payload) === draft.payload_sha256
      && await ownerIsEligible(db, actor, projectId, draft.owner_id);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AppError") throw error;
  }
  return { draft, status: !current ? "stale" as const : draft.approved ? "approved" as const : "draft" as const };
}

export async function getDecisionDraft(actor: Actor, projectId: string, baselineId: string, draftId: string) {
  if (![baselineId, draftId].every(isUuid)) throw notFound("Decision draft");
  return withTx(async (db) => {
    await requireProject(db, actor, projectId);
    await lock(db, actor);
    return readDecisionDraft(db, actor, projectId, baselineId, draftId);
  });
}
