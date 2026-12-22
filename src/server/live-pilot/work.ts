import type pg from "pg";
import { recordAudit } from "../audit";
import { canonicalHash } from "../sourcing/canonical";
import { approvedAddresses } from "../gc-intake/trade-directory";
import { acceptLiveFollowupForecast, acceptLiveForecastRevision, createLiveForecastBaseline }
  from "../gc-intake/gmail-live-forecast";
import { approveLiveFollowup, draftLiveFollowup, followupBodyText, sendLiveFollowup } from "../gc-intake/gmail-live-followup";
import {
  approveLiveInquiry, inspectLiveMessage, recordLiveFollowupReply, recordLiveReply, reviewLiveFollowupReply,
  reviewLiveRegister, sendLiveInquiry, type LiveContext,
} from "../gc-intake/gmail-live-test";
import { loadInquiryPlan, prepareLiveInquiries, refreshDraftInquiries, signOffLines } from "../gc-intake/inquiry-plan";
import { returnByDate } from "../gc-intake/reply-clock";
import { plainCondition } from "../gc-intake/sentences";
import { inboxScope, replyTargetFor, resolveInboxItem, singleMessageId } from "../gc-intake/live-inbox";
import { countModelCalls, type PilotModel } from "./model";
import { isTransientFailure, pilotFailure } from "./failure";
import { recordMailboxTrouble } from "./mailbox";
import { isMailboxBusy } from "../gc-intake/mailbox-busy";

/**
 * What Pier does by itself once a project exists, and the four things a person approves.
 *
 * The automatic half: prepare the inquiries for the matched trades, read every reply Pier sent a
 * request to, record and compare it, turn the reviewed figures into a schedule, and draft the one
 * question that is worth asking next. The half a person owns: each outbound message (its exact
 * content, its approved recipient) and declining a prepared inquiry.
 *
 * Every automatic step is idempotent at the database, not at the screen: the inquiry plan refuses a
 * second inquiry for the same package and contact, the reply record refuses a second copy of the same
 * message, a forecast baseline is written once, and a question is one open draft per inquiry.
 */
const scope = (ctx: LiveContext) => [ctx.binding.orgId, ctx.binding.bindingId] as const;
const digest = /^[0-9a-f]{64}$/;

export type StepName = "inquiries" | "research" | "questions";

interface StepRow {
  state: "running" | "done" | "failed";
  attempts: number;
  last_error: string | null;
}

async function stepRow(ctx: LiveContext, projectId: string, step: StepName): Promise<StepRow | null> {
  // The questions step repeats: one question is prepared after each answer, so it is not a one-time
  // step and only the inquiries step is written here.
  const { rows } = await ctx.db.query<StepRow>(
    `select state, attempts, last_error from gc_live_pilot_steps
      where (org_id,binding_id,project_id,step) = ($1,$2,$3,$4)`, [...scope(ctx), projectId, step]);
  return rows[0] ?? null;
}

async function markStep(ctx: LiveContext, projectId: string, step: StepName, state: StepRow["state"],
  error: string | null = null) {
  await ctx.db.query(
    `insert into gc_live_pilot_steps (org_id,binding_id,project_id,step,state,attempts,last_error)
     values ($1,$2,$3,$4,$5,1,$6)
     on conflict (org_id,binding_id,project_id,step) do update
       set state = excluded.state, last_error = excluded.last_error, updated_at = now()`,
    [...scope(ctx), projectId, step, state, error?.slice(0, 300) ?? null]);
}

export interface InquiryRow {
  id: string;
  project_id: string;
  package_code: string | null;
  contact_id: string | null;
  status: "draft" | "approved" | "sending" | "provider_accepted" | "uncertain" | "rejected";
  attempt_id: string | null;
  envelope: {
    to: string; from: string; subject: string; bodyText: string; returnBy?: string | null;
    package?: { code: string; scope: string; needByWeek: number | null };
    counterparty?: { id: string; trade: string; company: string; address: string };
    attachments?: { filename: string; contentType: string; byteSize: number; sha256: string }[];
    readiness?: string | null;
  };
  envelope_sha256: string;
  approved_at: Date | null;
  provider_thread_id: string | null;
  rfc_message_id: string | null;
  register: { messageId: string; correlatedTo: string; from?: string; proposal: { facts: PilotFact[] } } | null;
  register_sha256: string | null;
  register_reviewed_by: string | null;
  register_reviewed_at: Date | null;
  forecast_baseline: {
    packageCode: string; reason: string;
    baseline: { requiredWeek: { value: number }; startWeek: { value: number }; originalLeadWeeks: { value: number };
      dependency: { kind: string } };
  } | null;
  forecast_revisions: {
    id: string; priorRevisionId: string | null; registerSha256: string; acceptedAt: string;
    evidence: { leadWeeks: PilotReplyFact<number>; basis: PilotReplyFact<string>; certainty: PilotReplyFact<string> };
    qualifications?: Record<string, string>; conditionalLead?: boolean;
    result: { forecast: { week: number; weeksBeyondNeed: number; exposure: string } | null; unknowns: string[];
      changeFromPreviousWeeks: number | null; baselineWeek: number | null };
  }[];
  baseline_version: number;
  created_at: Date;
  expires_at: Date;
}

export interface PilotFact {
  field: string; state: string; qualification?: string; conditional?: boolean;
  evidence: { value?: string | number; quote?: string }[];
}

export type PilotReplyFact<T> =
  | { state: "found"; value: T }
  | { state: "missing" | "unreadable" }
  | { state: "conflicting"; alternatives: { value: T }[] };

export async function inquiryRows(ctx: LiveContext, projectId: string, db: pg.Pool | pg.PoolClient = ctx.db) {
  const { rows } = await db.query<InquiryRow>(
    `select id, project_id, package_code, contact_id, status, attempt_id, envelope, envelope_sha256, approved_at,
            provider_thread_id, rfc_message_id, register, register_sha256, register_reviewed_by,
            register_reviewed_at,
            forecast_baseline, forecast_revisions, baseline_version, created_at, expires_at
       from gc_gmail_test_inquiries
      where (org_id,binding_id) = ($1,$2) and project_id = $3 and status <> 'rejected'
        and expires_at > clock_timestamp()
      order by package_code nulls last, created_at, id`,
    [...scope(ctx), projectId]);
  return rows;
}

/**
 * Prepare the inquiries the project's own packages and the approved directory already name: one per
 * approved firm that covers a package, preferred relationships first, and only while the package has
 * a scope line and something to attach. It runs once per project; a firm a person declined is never
 * prepared again, because the decline is a stored row rather than a deleted draft. A draft nobody has
 * approved is first prepared again from the plan as it reads now, so wording written earlier never waits
 * for an approval; the count includes those.
 */
export async function prepareInquiries(ctx: LiveContext, projectId: string, model: PilotModel) {
  const again = await refreshDraftInquiries(ctx, projectId).catch((error: unknown) => {
    console.error("Live Pilot draft refresh failed:", error instanceof Error ? error.message : error);
    return 0;
  });
  return again + await prepareNewInquiries(ctx, projectId, model);
}

async function prepareNewInquiries(ctx: LiveContext, projectId: string, model: PilotModel) {
  const step = await stepRow(ctx, projectId, "inquiries");
  if (step && (step.state === "done" || step.state === "running")) return 0;
  if (!model.enabled) return 0;
  const plan = await loadInquiryPlan(ctx, projectId, { modelReady: model.enabled, modelReason: model.reason });
  if (!plan.packages.length) return 0;
  await markStep(ctx, projectId, "inquiries", "running");
  try {
    const { rows: declined } = await ctx.db.query<{ package_code: string | null; contact_id: string | null }>(
      `select package_code, contact_id from gc_gmail_test_inquiries
        where (org_id,binding_id) = ($1,$2) and project_id = $3 and status = 'rejected'`,
      [...scope(ctx), projectId]);
    const refused = new Set(declined.map((row) => `${row.package_code}:${row.contact_id}`));
    const selections = plan.packages
      .filter((pkg) => !pkg.blocked)
      .flatMap((pkg) => pkg.contacts
        .filter((contact) => !contact.existing && !refused.has(`${pkg.code}:${contact.id}`))
        .map((contact) => ({ packageCode: pkg.code, contactId: contact.id })))
      .slice(0, 8);
    if (selections.length) {
      await prepareLiveInquiries(ctx, projectId, selections, { enabled: true });
    }
    await markStep(ctx, projectId, "inquiries", "done");
    return selections.length;
  } catch (error) {
    await markStep(ctx, projectId, "inquiries", "failed", pilotFailure(error));
    console.error("Live Pilot inquiry preparation failed:", error instanceof Error ? error.message : error);
    return 0;
  }
}

/** What a package's own schedule row says, from the register the documents seeded. */
export interface PackageSchedule {
  code: string; label: string; releaseWeek: number | null; needByWeek: number | null; dependsOn: string | null;
}

export async function packageSchedule(ctx: LiveContext, projectId: string): Promise<Map<string, PackageSchedule>> {
  const { rows } = await ctx.db.query<{ package_code: string; label: string; release_week: number | null;
    need_by_week: number | null; depends_on: string | null }>(
    `select package_code, label, release_week, need_by_week, depends_on from gc_package_register
      where org_id = $1 and project_id = $2 and package_code is not null`,
    [ctx.binding.orgId, projectId]);
  return new Map(rows.map((row) => [row.package_code, { code: row.package_code, label: row.label,
    releaseWeek: row.release_week, needByWeek: row.need_by_week, dependsOn: row.depends_on }]));
}

const found = <T>(fact: PilotReplyFact<T> | undefined): T | null =>
  fact && fact.state === "found" ? fact.value : null;

/**
 * The one value a reviewed fact states. A reply that gives a figure on its labelled line and again in the
 * prose cites both places, so the same value twice is one value; two different values are not one.
 */
export const provisional = (facts: PilotFact[], field: string) => {
  const fact = facts.find((item) => item.field === field);
  if (!fact || fact.state !== "provisional" || !fact.evidence.length) return null;
  const values = new Set(fact.evidence.map((item) => item.value));
  const value = values.size === 1 ? fact.evidence[0]?.value : undefined;
  return value === undefined ? null : value;
};

/**
 * The schedule each answered reply implies, recorded once per inquiry: the week the plan can start
 * the release, the week the documents need the package, the lead the trade stated and the trigger it
 * runs from. Every one of the four comes from a stored row; the two that are read from the schedule
 * are kept as stated assumptions with the sentence they were read from.
 */
export async function ensureBaseline(ctx: LiveContext, inquiry: InquiryRow, packages: Map<string, PackageSchedule>) {
  if (inquiry.forecast_baseline || !inquiry.package_code || !inquiry.register || !inquiry.register_sha256 ||
      !inquiry.register_reviewed_by) return null;
  const pkg = packages.get(inquiry.package_code);
  if (!pkg || pkg.needByWeek === null || pkg.releaseWeek === null) return null;
  const facts = inquiry.register.proposal.facts;
  const lead = provisional(facts, "lead_weeks");
  if (typeof lead !== "number" || !Number.isInteger(lead) || lead < 1) return null;
  const basis = provisional(facts, "lead_basis");
  if (typeof basis !== "string" || !basis.trim()) return null;
  const company = inquiry.envelope.counterparty?.company ?? "the trade";
  const dependency = pkg.dependsOn
    ? { kind: "unknown" as const, rationale: `The schedule lists ${pkg.dependsOn} before this package and does not `
      + "say how much of its lead overlaps that release." }
    : { kind: "sequential" as const, rationale: "The package is released on its own, so its lead runs from the "
      + "week the schedule gives for procurement to start." };
  try {
    const created = await createLiveForecastBaseline(ctx, inquiry.id, inquiry.register_sha256, {
      packageCode: pkg.code,
      timeBasis: { unit: "project_week", origin: "Project week 1 is the notice to proceed in the milestone schedule." },
      startWeek: { kind: "assumption", value: pkg.releaseWeek,
        rationale: `Assumed from the milestone schedule: procurement for this package can start in project week ${pkg.releaseWeek}.` },
      requiredWeek: { kind: "assumption", value: pkg.needByWeek,
        rationale: `Assumed from the milestone schedule: the package is required on site in project week ${pkg.needByWeek}.` },
      originalLeadWeeks: { kind: "assumption", value: lead,
        rationale: `The reply from ${company} states ${lead} weeks.` },
      dependency,
      reason: `Recorded from the reply ${company} sent.`,
    });
    // The baseline says where the lead time runs from; the forecast is the week it lands in, computed
    // from the same reviewed reply so the register states the figure the trade's own words support.
    await acceptLiveForecastRevision(ctx, inquiry.id, { registerSha256: inquiry.register_sha256,
      priorRevisionId: null, reason: "Recorded from the reply." }).catch((error: unknown) => {
      if (!(error instanceof Error) || !/already accepted/i.test(error.message)) throw error;
    });
    return created;
  } catch (error) {
    if (error instanceof Error && /already exists|already accepted/i.test(error.message)) return null;
    throw error;
  }
}

interface FollowupRow {
  id: string; inquiry_id: string; status: string; attempt_id: string | null; forecast_revision_id: string;
  envelope: { subject: string; bodyText: string; to: string; objective: string; selection: string };
  rfc_message_id: string | null; created_at: Date; approved_at: Date | null;
}

export async function followupRows(ctx: LiveContext, projectId: string) {
  const { rows } = await ctx.db.query<FollowupRow>(
    `select f.id, f.inquiry_id, f.status, f.attempt_id, f.forecast_revision_id, f.envelope, f.rfc_message_id,
            f.created_at, f.approved_at
       from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where (f.org_id,f.binding_id) = ($1,$2) and i.project_id = $3 and i.status <> 'rejected'
        and i.expires_at > clock_timestamp()
      order by f.created_at, f.id`,
    [...scope(ctx), projectId]);
  return rows;
}

export interface AnswerRow {
  followup_id: string; messageId: string; reply_sha256: string; reviewed_sha256: string | null; created_at: Date;
}

export async function answerRows(ctx: LiveContext, projectId: string) {
  const { rows } = await ctx.db.query<AnswerRow>(
    `select r.followup_id, r.reply->>'messageId' as "messageId", r.reply_sha256, v.reviewed_sha256, r.created_at
       from gc_gmail_followup_replies r
       join gc_gmail_test_followups f on f.id = r.followup_id
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
       left join gc_gmail_followup_reviews v on v.reply_id = r.id
      where (f.org_id,f.binding_id) = ($1,$2) and i.project_id = $3`,
    [...scope(ctx), projectId]);
  return rows;
}

function tipRevision(inquiry: InquiryRow) {
  const version = inquiry.baseline_version ?? 1;
  return inquiry.forecast_revisions.filter((item) =>
    ((item as { baselineVersion?: number }).baselineVersion ?? 1) === version).at(-1) ?? null;
}

/**
 * One reply, read once. The message is inspected for its own identity and body, correlated to the
 * request it answers inside the server, interpreted once against the durable ledger, reviewed against
 * that exact record and, when it carries a lead time, turned into the package's schedule.
 *
 * A person never sees the body and never attests it: the checks that used to prove an operator had
 * read the text are still run, on Pier's own read, so a reply that does not answer a request Pier
 * sent — wrong thread, wrong sender, wrong references, more than one Message-ID — is refused here.
 */
export async function readReply(ctx: LiveContext, item: { ref: string }, model: PilotModel) {
  if (!model.provider) throw new Error("Reading a reply needs the model gate.");
  const row = await resolveInboxItem(inboxScope(ctx), item.ref);
  if (!row.inquiry_id) throw new Error("That message does not answer a request Pier sent.");
  const inspected = await inspectLiveMessage(ctx, row.provider_message_id);
  const messageId = singleMessageId(inspected.rfcMessageId);
  const inReplyTo = await ctx.pilot.liveTest(async (connector) => {
    const selected = await connector.inspectTestMessage(ctx.operator, row.provider_message_id, ctx.ready);
    return selected.headers.find((header) => header.name.toLowerCase() === "in-reply-to")?.value.trim() ?? "";
  });
  const target = await replyTargetFor(ctx, row.inquiry_id, inReplyTo);
  const attestation = { counterpartSentMessageId: messageId, bodySha256: inspected.bodySha256 };
  const options = { enabled: true as const, provider: model.provider };
  if (target.target === "inquiry") {
    const recorded = await recordLiveReply(ctx, target.refId, row.provider_message_id, attestation, options);
    await reviewLiveRegister(ctx, target.refId, recorded.sha256);
    // The first answer on a request is also the schedule it puts the package on, when the reply carries
    // a lead time and the project's own documents say when the release can start and when it is needed.
    const owner = await ctx.db.query<{ project_id: string }>(
      `select project_id from gc_gmail_test_inquiries where id = $1`, [target.refId]);
    const projectId = owner.rows[0]?.project_id;
    if (projectId) {
      const [packages, rows] = await Promise.all([packageSchedule(ctx, projectId), inquiryRows(ctx, projectId)]);
      const inquiry = rows.find((item) => item.id === target.refId);
      if (inquiry) await ensureBaseline(ctx, inquiry, packages);
    }
    return { target: "inquiry" as const, refId: target.refId };
  }
  const recorded = await recordLiveFollowupReply(ctx, target.refId, row.provider_message_id, attestation, options);
  const reviewed = await reviewLiveFollowupReply(ctx, target.refId, recorded.sha256);
  const current = await ctx.db.query<{ id: string; forecast_baseline: unknown; forecast_revisions: { id: string;
    baselineVersion?: number }[]; baseline_version: number }>(
    `select i.id, i.forecast_baseline, i.forecast_revisions, i.baseline_version
       from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id where f.id = $1`,
    [target.refId]);
  const inquiry = current.rows[0];
  const version = inquiry?.baseline_version ?? 1;
  const tip = inquiry?.forecast_revisions.filter((revision) => (revision.baselineVersion ?? 1) === version).at(-1);
  if (inquiry && tip) {
    await acceptLiveFollowupForecast(ctx, target.refId, { reviewedSha256: reviewed.sha256,
      priorRevisionId: tip.id, reason: "Recorded from the reply." }).catch((error: unknown) => {
      // An answer whose figures do not change the record is still an answer; only a refusal to accept
      // because the revision is stale or not new is ignored.
      if (!(error instanceof Error) || !/stale|already|not newly reviewed/i.test(error.message)) throw error;
    });
  }
  return { target: "followup" as const, refId: target.refId };
}

/** Whether this mailbox has already recorded the reply behind one admitted message. */
async function alreadyRecorded(ctx: LiveContext, messageKey: string) {
  const { rows } = await ctx.db.query<{ recorded: boolean }>(
    `select exists (select 1 from gc_gmail_test_inquiries q
                     where (q.org_id,q.binding_id) = ($1,$2) and q.reply_message_key = $3)
          or exists (select 1 from gc_gmail_followup_replies fr
                      join gc_gmail_test_followups f on f.id = fr.followup_id
                     where (f.org_id,f.binding_id) = ($1,$2) and fr.message_key = $3) as recorded`,
    [...scope(ctx), messageKey]);
  return rows[0]?.recorded === true;
}

/** How many paid readings one reply gets before Pier stops reading it by itself. */
const replyReadTries = 2;

export interface ReplyPass {
  recorded: number;
  failed: number;
}

/**
 * Every reply the mailbox admitted as an answer to a request Pier sent, newest last, read once. A
 * reply that fails is counted against its message and not retried on the next pass: the same one
 * bounded retry the project message gets belongs to the person, and there is nothing on the screen
 * for a reply to press.
 */
export async function readReplies(ctx: LiveContext, projectId: string, model: PilotModel,
  mailbox: { items: { ref: string; kind: string; disposition: string; recorded: boolean }[] }): Promise<ReplyPass> {
  const pass: ReplyPass = { recorded: 0, failed: 0 };
  // Without the model nothing can be read, and a reply must not spend its tries on that.
  if (!model.enabled) return pass;
  const waiting = mailbox.items.filter((item) => item.kind === "inquiry_reply" && item.disposition === "known" && !item.recorded);
  // A reply that has used up its tries is set aside before the pass picks its three, so it cannot crowd out
  // the replies behind it.
  const spentRows = waiting.length ? (await ctx.db.query<{ message_key: string }>(
    `select message_key from gc_live_pilot_attempts where (org_id,binding_id) = ($1,$2) and message_key = any($3::text[])
        and outcome = 'failed' and attempts >= $4`,
    [...scope(ctx), waiting.map((item) => item.ref), replyReadTries])).rows : [];
  const spent = new Set(spentRows.map((row) => row.message_key));
  const pending = waiting.filter((item) => !spent.has(item.ref));
  for (const item of pending.slice(0, 3)) {
    const client = await ctx.db.connect();
    let locked = false;
    const counted = countModelCalls(model);
    let tried = 0;
    try {
      const { rows: lock } = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked", [`pilot-reply:${item.ref}`]);
      locked = lock[0]?.locked === true;
      if (!locked) continue;
      // The list a tab holds can be a second old, so the record decides, and it decides while the reply is
      // held: a reply already answered is never read, or paid for, a second time.
      if (await alreadyRecorded(ctx, item.ref)) continue;
      // Another pass can have spent the reply's last try after this one picked it, so the count is read while it is held.
      const { rows } = await ctx.db.query<{ outcome: string; attempts: number }>(
        `select outcome, attempts from gc_live_pilot_attempts where (org_id,binding_id,message_key) = ($1,$2,$3)`,
        [...scope(ctx), item.ref]);
      if (rows[0]?.outcome === "failed" && rows[0].attempts >= replyReadTries) continue;
      tried = rows[0]?.attempts ?? 0;
      await readReply(ctx, item, counted.model);
      pass.recorded += 1;
    } catch (error) {
      // A busy mailbox, or any trouble reaching it before the model was called, is nothing the reply did:
      // no attempt is recorded and it is read on a later pass. A busy mailbox holds every other reply too, so
      // the pass ends; any other trouble leaves the next reply its turn.
      if (!counted.called() && isTransientFailure(error)) {
        console.error("Live Pilot reply not read yet:", error instanceof Error ? error.message : error);
        await recordMailboxTrouble(ctx, error);
        if (isMailboxBusy(error)) return pass;
        continue;
      }
      pass.failed += 1;
      // After a paid call the reply has used one of its tries; a refusal before the model (a reply that is
      // not an answer to a request Pier sent) would fail the same way again, so it is not tried again.
      const attempts = counted.called() ? tried + 1 : replyReadTries;
      await ctx.db.query(
        `insert into gc_live_pilot_attempts (org_id, binding_id, message_key, attempts, outcome, last_error, updated_at, expires_at)
         values ($1,$2,$3,$4,'failed',$5,now(), now() + interval '24 hours')
         on conflict (org_id,binding_id,message_key) do update
           set attempts = excluded.attempts, last_error = excluded.last_error, updated_at = now()`,
        [...scope(ctx), item.ref, Math.max(attempts, 1), pilotFailure(error).slice(0, 300)]).catch(() => undefined);
      console.error("Live Pilot reply read failed:", pilotFailure(error));
    } finally {
      if (locked) {
        await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [`pilot-reply:${item.ref}`])
          .catch(() => undefined);
      }
      client.release();
    }
  }
  return pass;
}

/** A question that is out or may be out. An approval that never reached the provider is not in flight. */
const inFlight = (followup: { status: string; attempt_id?: string | null }) =>
  followup.status === "draft" || followup.status === "sending" || followup.status === "uncertain"
  || (followup.status === "approved" && !!followup.attempt_id);

/**
 * An answer read before the schedule could place it is placed on a later pass, from the same reviewed
 * reply: the baseline and the first forecast are written once, so a reply already on the record gets them
 * and one that has them is left alone.
 */
async function placeAnsweredInquiries(ctx: LiveContext, projectId: string) {
  const rows = await inquiryRows(ctx, projectId);
  const waiting = rows.filter((row) => !row.forecast_baseline && row.register_reviewed_by);
  if (!waiting.length) return;
  const packages = await packageSchedule(ctx, projectId);
  for (const row of waiting) {
    await ensureBaseline(ctx, row, packages).catch((error: unknown) => {
      console.error("Live Pilot could not place an answer on the schedule:", error instanceof Error ? error.message : error);
    });
  }
}

/**
 * The one question worth asking next, prepared and not sent: after a package is forecast past the
 * week it is needed and the trade's answer is still an estimate, or after a reply states a capacity it
 * cannot yet stand behind. One open question per inquiry, at most two per request, so nobody is
 * chased twice for the same fact.
 */
export async function prepareQuestions(ctx: LiveContext, projectId: string) {
  await placeAnsweredInquiries(ctx, projectId);
  const inquiries = await inquiryRows(ctx, projectId);
  await withdrawStaleQuestions(ctx, projectId);
  await refreshDraftQuestions(ctx, projectId);
  const followups = await followupRows(ctx, projectId);
  const answers = await answerRows(ctx, projectId);
  const signOff = await signOffLines(ctx);
  let prepared = 0;
  for (const inquiry of inquiries) {
    if (inquiry.status !== "provider_accepted" || !inquiry.register_reviewed_by) continue;
    const mine = followups.filter((item) => item.inquiry_id === inquiry.id);
    if (mine.length >= 2 || mine.some((item) => inFlight(item))) continue;
    // One question at a time: while the last one is out and unanswered, another is not drafted, because
    // the answer is what the next question has to be written against.
    if (mine.length && !answers.some((answer) => answer.followup_id === mine.at(-1)!.id)) continue;
    const tip = tipRevision(inquiry);
    const forecast = tip?.result.forecast ?? null;
    if (!tip || !forecast || forecast.weeksBeyondNeed === 0) continue;
    // The claim a question is built from is the newest thing the trade actually said about it.
    const facts = await latestFacts(ctx, inquiry);
    const question = buildQuestion(inquiry, tip, facts);
    if (!question) continue;
    const draft = await draftLiveFollowup(ctx, inquiry.id, { forecastRevisionId: tip.id,
      objective: question.objective, selection: question.selection, bodyText: question.bodyText, signOff })
      .catch((error: unknown) => {
        if (error instanceof Error && /still unresolved/.test(error.message)) return null;
        throw error;
      });
    if (draft) prepared += 1;
  }
  return prepared;
}

async function latestFacts(ctx: LiveContext, inquiry: InquiryRow) {
  const latest = await ctx.db.query<{ facts: PilotFact[] | null }>(
    `select v.reviewed_register->'proposal'->'facts' as facts
       from gc_gmail_followup_replies r join gc_gmail_test_followups f on f.id = r.followup_id
       left join gc_gmail_followup_reviews v on v.reply_id = r.id
      where f.inquiry_id = $1 order by r.created_at desc, r.id limit 1`, [inquiry.id]);
  return latest.rows[0]?.facts ?? inquiry.register?.proposal.facts ?? [];
}

/**
 * A drafted question is pinned to the forecast it was written against. When the trade's next answer moves
 * the figure, the older draft asks about a week the record no longer states, so it is withdrawn rather
 * than shown: it was never sent, and the answer it would have asked for has already been given.
 */
export async function withdrawStaleQuestions(ctx: LiveContext, projectId: string) {
  const inquiries = await inquiryRows(ctx, projectId);
  const followups = await followupRows(ctx, projectId);
  for (const followup of followups.filter((item) => item.status === "draft")) {
    const inquiry = inquiries.find((row) => row.id === followup.inquiry_id);
    const tip = inquiry ? tipRevision(inquiry) : null;
    if (inquiry && tip && tip.id === followup.forecast_revision_id) continue;
    await ctx.db.query(
      `delete from gc_gmail_test_followups f where f.id = $1 and f.status = 'draft' and f.attempt_id is null
        and (f.org_id,f.binding_id) = ($2,$3)`, [followup.id, ...scope(ctx)]).catch(() => undefined);
  }
}

/**
 * The question and why it is asked, written the way a general contractor writes to a trade: a greeting by
 * first name, where the package now lands against the week it is needed, what the trade said that the
 * question rests on, and what is being asked. The trade's own stated condition is quoted whole, never
 * cut off, and nothing here is written for one project.
 */
export function buildQuestion(inquiry: InquiryRow, tip: InquiryRow["forecast_revisions"][number], facts: PilotFact[]) {
  const pkg = inquiry.envelope.package;
  const forecast = tip.result.forecast;
  if (!pkg || !forecast) return null;
  const lead = found(tip.evidence.leadWeeks);
  const basis = found(tip.evidence.basis);
  const certainty = found(tip.evidence.certainty);
  const supplier = inquiry.envelope.counterparty?.company ?? "the trade";
  const label = pkg.scope ? pkg.scope.split(/[.;]/)[0]!.trim().replace(/,\s*[A-Z]{1,4}-\d{1,4}$/, "") : pkg.code;
  const named = /^[A-Z][a-z]+(\s|$)/.test(label) ? `${label.charAt(0).toLowerCase()}${label.slice(1)}` : label;
  const greeting = /^Hello ([^,\r\n]+),/.exec(inquiry.envelope.bodyText)?.[1];
  // A stated capacity is what a question can settle; a stated schedule problem is what it explains.
  const claims = facts.filter((fact) =>
    ["supplier_capacity_assertion", "supplier_schedule_assertion"].includes(fact.field) &&
    fact.state !== "unknown" && fact.evidence.length > 0);
  const claim = claims.find((fact) => fact.field === "supplier_capacity_assertion") ?? claims.at(-1);
  const stated = claim ? statedClaim(String(claim.evidence[0]?.value ?? claim.evidence[0]?.quote ?? "")) : "";
  const weeks = forecast.weeksBeyondNeed;
  const landing = pkg.needByWeek === null
    ? `On what you have told us, the ${named} would arrive in project week ${forecast.week}.`
    : `On what you have told us, the ${named} would arrive in project week ${forecast.week}, and we need it in `
      + `project week ${pkg.needByWeek}, so it would be ${weeks} ${weeks === 1 ? "week" : "weeks"} later than we need it.`;
  const asEstimate = certainty === "estimate" || certainty === null;
  const given = lead === null ? null
    : `You gave ${lead} ${lead === 1 ? "week" : "weeks"}${basis ? `, counted ${basis.replace(/^from\s+/i, "from ")},` : ""}`
      + ` as ${certainty === "commitment" ? "a commitment" : certainty === "estimate" ? "an estimate" : "a figure"}.`;
  const paragraphs = [
    greeting ? `Hello ${greeting},` : "Hello,",
    `Thank you for your last message. ${landing}`,
    ...(stated ? [`You said: ${stated}`, "Can you confirm that in writing, and tell us what you need from us before it holds?"]
      : []),
    ...(asEstimate ? [`${given ? `${given} ` : ""}What would turn that into a commitment, and what would make you withdraw it?`]
      : []),
    ...(!stated && !asEstimate ? ["Has anything changed since your last message that would move this date?"] : []),
  ];
  return {
    objective: `Confirm the ${label.toLowerCase()} lead time with ${supplier}`,
    selection: claim ? "The capacity the trade stated" : "What would make the lead time a commitment",
    bodyText: paragraphs.join("\r\n\r\n"),
    basis: `The package is forecast in project week ${forecast.week} against a need in week ${pkg.needByWeek}.`,
  };
}

/** The trade's stated condition as one full sentence: whole, without a note appended after a semicolon. */
function statedClaim(text: string) {
  const one = plainCondition(text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-").replace(/[^\x20-\x7e]/g, " "));
  const head = one.split(";")[0]!.trim();
  const whole = head.length >= 25 ? head : one;
  return whole ? `${whole.charAt(0).toUpperCase()}${whole.slice(1)}.` : "";
}

/**
 * A question drafted earlier is written again in today's wording while nobody has approved it. An approved
 * or sent question is never touched: the draft is replaced only while it is a draft, with no approval and
 * no send attempt, and the next pass prepares the same question again from the record.
 */
export async function refreshDraftQuestions(ctx: LiveContext, projectId: string) {
  const inquiries = await inquiryRows(ctx, projectId);
  const followups = await followupRows(ctx, projectId);
  const signOff = await signOffLines(ctx);
  let replaced = 0;
  for (const followup of followups.filter((item) => item.status === "draft" && !item.approved_at && !item.attempt_id)) {
    const inquiry = inquiries.find((row) => row.id === followup.inquiry_id);
    const tip = inquiry ? tipRevision(inquiry) : null;
    if (!inquiry || !tip || tip.id !== followup.forecast_revision_id) continue;
    const question = buildQuestion(inquiry, tip, await latestFacts(ctx, inquiry));
    if (!question) continue;
    const bodyText = followupBodyText(question.bodyText, returnByDate(new Date()), signOff);
    const current = followup.envelope.bodyText.replace(/\r?\n/g, "\n");
    const wording = (text: string) => text.replace(/\r?\n/g, "\n").replace(/Please reply by [^\n]*/, "");
    if (wording(bodyText) === wording(current)) continue;
    const { rowCount } = await ctx.db.query(
      `delete from gc_gmail_test_followups f where f.id = $1 and f.status = 'draft' and f.attempt_id is null
        and f.approved_at is null and (f.org_id,f.binding_id) = ($2,$3)`, [followup.id, ...scope(ctx)]);
    if (rowCount !== 1) continue;
    await recordAudit(ctx.db, ctx.actor, { eventType: "followup_draft_prepared_again", entityType: "gc_gmail_test_followup",
      entityId: followup.id, projectId, metadata: { inquiryId: inquiry.id, forecastRevisionId: tip.id } });
    replaced += 1;
  }
  return replaced;
}

export type InquiryAction =
  | { kind: "sent"; inquiryId: string }
  | { kind: "edited"; inquiryId: string }
  | { kind: "rejected"; inquiryId: string };

async function requireDraft(ctx: LiveContext, projectId: string, inquiryId: string) {
  const row = await requireInquiry(ctx, projectId, inquiryId);
  if (row.status !== "draft") throw new Error("That inquiry was already dealt with. Reload the page.");
  return row;
}

async function requireInquiry(ctx: LiveContext, projectId: string, inquiryId: string) {
  const { rows } = await ctx.db.query<{ id: string; status: string; attempt_id: string | null;
    envelope: InquiryRow["envelope"] }>(
    `select id, status, attempt_id, envelope from gc_gmail_test_inquiries
      where id = $1 and project_id = $2 and (org_id,binding_id) = ($3,$4)`,
    [inquiryId, projectId, ...scope(ctx)]);
  const row = rows[0];
  if (!row) throw new Error("That inquiry is not on this project.");
  return row;
}

/**
 * An approval that never became a send goes back to the draft it was. The row was approved against its
 * own digest and nothing was dispatched, so it is still the message a person can read in front of them:
 * leaving it approved would show a message as sent that no provider was ever asked to send, and would
 * leave nothing on the screen to press.
 */
async function releaseUnsentApproval(ctx: LiveContext, inquiryId: string) {
  await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'draft', approved_by = null, approved_at = null
      where id = $1 and (org_id,binding_id) = ($2,$3) and status = 'approved' and attempt_id is null`,
    [inquiryId, ...scope(ctx)]);
}

/** Approve one exact inquiry and send it, in that order and to nothing but its approved recipient. */
export async function sendInquiry(ctx: LiveContext, projectId: string, inquiryId: string) {
  // Everything that can refuse the send without trying it is settled before the approval is recorded.
  if (!ctx.directory.length) throw new Error(ctx.directoryError ?? "No approved trade directory contact is configured.");
  const row = await requireInquiry(ctx, projectId, inquiryId);
  // A row left approved by an interrupted run is the same message, so the send resumes from it rather
  // than asking the person to approve what they already approved.
  const prepared = row.status === "draft" || (row.status === "approved" && row.attempt_id === null);
  if (!prepared) throw new Error("That inquiry was already dealt with. Reload the page.");
  if (row.status === "draft") {
    const { rows } = await ctx.db.query<{ envelope_sha256: string }>(
      `select envelope_sha256 from gc_gmail_test_inquiries where id = $1`, [row.id]);
    const sha256 = rows[0]?.envelope_sha256 ?? "";
    if (!digest.test(sha256)) throw new Error("That inquiry cannot be approved. Reload the page.");
    await approveLiveInquiry(ctx, row.id, sha256);
  }
  try {
    return await sendLiveInquiry(ctx, row.id, approvedAddresses(ctx.directory));
  } catch (error) {
    await releaseUnsentApproval(ctx, row.id);
    throw error;
  }
}

/**
 * Change the wording of one prepared inquiry. A send is approved against the exact message, so the
 * stored digest is recomputed here and the approval a later click records is the approval of the
 * edited text, never of the text it replaced.
 */
export async function editInquiry(ctx: LiveContext, projectId: string, inquiryId: string, bodyText: string) {
  const row = await requireDraft(ctx, projectId, inquiryId);
  const text = bodyText.replace(/\r\n/g, "\n").trim();
  if (text.length < 40) throw new Error("An inquiry needs a short message before it can be sent.");
  if (text.length > 4000) throw new Error("That message is too long to send.");
  if (!/^[\x20-\x7e\n]+$/.test(text)) throw new Error("That message carries characters mail cannot send.");
  const envelope = { ...row.envelope, bodyText: text.replace(/\n/g, "\r\n") };
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set envelope = $2, envelope_sha256 = $3
      where id = $1 and status = 'draft' and (org_id,binding_id) = ($4,$5)`,
    [row.id, envelope, canonicalHash(envelope), ...scope(ctx)]);
  if (rowCount !== 1) throw new Error("That inquiry changed while it was being edited. Reload the page.");
  return envelope.bodyText;
}

/** Decline one prepared inquiry. The firm is not asked, and is not prepared again. */
export async function rejectInquiry(ctx: LiveContext, projectId: string, inquiryId: string) {
  const row = await requireDraft(ctx, projectId, inquiryId);
  const { rowCount } = await ctx.db.query(
    `update gc_gmail_test_inquiries set status = 'rejected'
      where id = $1 and status = 'draft' and (org_id,binding_id) = ($2,$3)`, [row.id, ...scope(ctx)]);
  if (rowCount !== 1) throw new Error("That inquiry was already dealt with. Reload the page.");
}

/** Approve the exact prepared question and send it into the thread it belongs to. */
export async function sendQuestion(ctx: LiveContext, projectId: string, followupId: string) {
  const { rows } = await ctx.db.query<{ id: string; status: string; attempt_id: string | null;
    envelope_sha256: string }>(
    `select f.id, f.status, f.attempt_id, f.envelope_sha256 from gc_gmail_test_followups f
       join gc_gmail_test_inquiries i on i.id = f.inquiry_id
      where f.id = $1 and i.project_id = $2 and (f.org_id,f.binding_id) = ($3,$4)`,
    [followupId, projectId, ...scope(ctx)]);
  const row = rows[0];
  if (!row) throw new Error("That question is not on this project.");
  if (!ctx.directory.length) throw new Error(ctx.directoryError ?? "No approved trade directory contact is configured.");
  const prepared = row.status === "draft" || (row.status === "approved" && row.attempt_id === null);
  if (!prepared) throw new Error("That question was already dealt with. Reload the page.");
  if (row.status === "draft") await approveLiveFollowup(ctx, row.id, row.envelope_sha256);
  try {
    return await sendLiveFollowup(ctx, row.id, approvedAddresses(ctx.directory));
  } catch (error) {
    // The same rule as an inquiry: an approval that never reached the provider is a draft again.
    await ctx.db.query(
      `update gc_gmail_test_followups set status = 'draft', approved_by = null, approved_at = null
        where id = $1 and (org_id,binding_id) = ($2,$3) and status = 'approved' and attempt_id is null`,
      [row.id, ...scope(ctx)]);
    throw error;
  }
}
