import type { Actor } from "../src/server/actor";
import { getConfig } from "../src/server/config";
import { closePool, getPool, withTx } from "../src/server/db/pool";
import { approveDecisionDraft, authorizeSyntheticFollowupParticipant, createDecisionDraft } from "../src/server/gc-intake/decision-approval";
import { closeFollowup, dispatchFollowupAttempt, queueFollowupAttempt } from "../src/server/gc-intake/followup-result";
import { appendForecastRevision, createForecastBaseline } from "../src/server/gc-intake/forecast-history";
import { approveInquiry, dispatchNextInquiry, getInquiryReview } from "../src/server/gc-intake/inquiry";
import type { ProcurementBaseline } from "../src/server/gc-intake/procurement-forecast";
import { decideIntake, ingestSyntheticFixture, type SyntheticMailboxFixture } from "../src/server/gc-intake/service";
import { getInquiryRegister, ingestSyntheticTradeReply, type SyntheticTradeReply } from "../src/server/gc-intake/trade-replies";
import { canonicalHash } from "../src/server/sourcing/canonical";
import { getObjectStore } from "../src/server/storage/object-store";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { intakeDemoActor, requireLocalIntakeDemo } from "./gc-intake-demo";
import { loadLocalEnv } from "./env";

export const SUMMIT_PROJECT = "d5b0f4c0-6ce6-4d5f-9f4a-0b3d2af0f401";
const senderAddress = "design@studio.example.invalid";
const inboxLocal = "intake";

function summitFixture(mailboxAddress: string): SyntheticMailboxFixture {
  return {
    source: "synthetic_fixture_v1",
    providerEnvelopeId: `summit-original-${mailboxAddress}`,
    providerThreadId: `summit-thread-${mailboxAddress}`,
    priorProviderEnvelopeId: null,
    senderAddress,
    receivedAt: "2027-01-08T15:00:00Z",
    email: {
      providerSourceId: "original-message", filename: "summit-intake.eml",
      bytes: Buffer.from(`From: ${senderAddress}\r\nTo: ${mailboxAddress}\r\nSubject: Summit Office Development · package sheet\r\n\r\nAttached are the provisional structural steel and metal deck details for Summit Office Development. The roof crane plan and the drawing specification are not readable in this fictional fixture.\r\n`),
    },
    packageSheet: {
      providerSourceId: "package-sheet", filename: "summit-packages.csv",
      bytes: Buffer.from([
        "package_code,project_name,job_reference,scope,need_by_week,depends_on",
        "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
        "metal_deck,Summit Office Development,SUM-104,Roofing,44,steel",
        "",
      ].join("\n")),
    },
    drawing: { providerSourceId: "drawing", filename: "summit-steel-drawing.pdf", bytes: Buffer.from([0xff, 0x00, 0x8a]) },
  };
}

function tradeReply(input: {
  messageId: string; threadId: string; inquiryMessageId: string; inquiryId: string; priorMessageId: string | null;
  sender: string; recipient: string; leadWeeks: number; receivedAt: string;
}): SyntheticTradeReply {
  return {
    source: "synthetic_trade_reply_v1",
    providerMessageId: input.messageId,
    providerThreadId: input.threadId,
    inReplyTo: input.priorMessageId ? null : input.inquiryMessageId,
    inquiryReference: input.inquiryId,
    priorProviderMessageId: input.priorMessageId,
    senderAddress: input.sender,
    recipientAddress: input.recipient,
    receivedAt: input.receivedAt,
    email: {
      providerSourceId: "trade-email", filename: "summit-trade-reply.eml",
      bytes: Buffer.from(`From: ${input.sender}\r\nTo: ${input.recipient}\r\nSubject: Re: Summit Office Development · availability\r\n\r\nFictional trade reply. See the bounded fixture sheet.\r\n`),
    },
    attachments: [{
      providerSourceId: "trade-sheet", filename: "summit-lead-times.csv",
      bytes: Buffer.from([
        "package_code,lead_weeks,lead_time_basis,certainty,exclusions",
        `steel,${input.leadWeeks},After approved submittals,estimate,Installation excluded`,
        "metal_deck,6,After verified field dimensions,estimate,",
        "",
      ].join("\n")),
    }],
    sheetSourceId: "trade-sheet",
  };
}

const assumed = (value: number, rationale: string) => ({ kind: "assumption" as const, value, rationale });

export const summitSteelBaseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(16, "Fictional design phase before release"),
  requiredWeek: assumed(48, "Fictional owner need-by milestone"),
  originalLeadWeeks: assumed(34, "Original planning assumption, not a supplier quote"),
  dependency: { kind: "sequential", rationale: "Assumes submittals release after design; not a full critical path" },
  leadTimeBasis: "After approved submittals",
};

export const summitDeckBaseline: ProcurementBaseline = {
  timeBasis: { unit: "project_week", origin: "Notice to proceed" },
  startWeek: assumed(20, "Fictional design phase before roof release"),
  requiredWeek: assumed(44, "Fictional owner need-by milestone"),
  originalLeadWeeks: assumed(6, "Original planning assumption, not a supplier quote"),
  dependency: { kind: "unknown", rationale: "Roof sequence depends on an unresolved crane plan" },
  leadTimeBasis: "After verified field dimensions",
};

export async function seedSummitWorkspace(options: { actor?: Actor; projectId?: string } = {}) {
  requireLocalIntakeDemo();
  const actor = options.actor ?? intakeDemoActor;
  const projectId = options.projectId ?? SUMMIT_PROJECT;
  const database = getConfig().databaseUrl;
  if (!["localhost", "127.0.0.1"].includes(new URL(database).hostname)) throw new Error("Synthetic workspace seeding requires a loopback database");

  const mailbox = randomUUID();
  const mailboxAddress = `${inboxLocal}-${mailbox}@summit.example.invalid`;
  await withTx(async (tx) => {
    await tx.query("insert into orgs (id, name) values ($1, $2) on conflict (id) do nothing", [actor.orgId, actor.orgName]);
    await tx.query(
      `insert into users (id, email, display_name, is_synthetic) values ($1, $2, $3, true)
       on conflict (id) do nothing`,
      [actor.userId, actor === intakeDemoActor ? "morgan@breakwater.example.invalid" : `${actor.userId}@synthetic.example.invalid`,
        actor.displayName]);
    await tx.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing",
      [actor.orgId, actor.userId]);
    await tx.query(
      `insert into sourcing_mailboxes (id, org_id, provider, address, display_name, enabled, created_by)
       values ($1, $2, 'synthetic', $3, 'Summit demo inbox', true, $4) on conflict (id) do nothing`,
      [mailbox, actor.orgId, mailboxAddress, actor.userId]);
    await tx.query(
      `insert into projects (id, org_id, name, job_reference, created_by)
       values ($1, $2, 'Summit Office Development', 'SUM-104', $3) on conflict (id) do nothing`,
      [projectId, actor.orgId, actor.userId]);
    await tx.query(
      `insert into gc_package_register (org_id, project_id, label, package_code, code_verified, source_label, created_by)
       values ($1, $2, 'Structural steel', 'steel', true, $3, $4),
              ($1, $2, 'Roofing', 'metal_deck', false, $3, $4),
              ($1, $2, 'Cooling', null, false, $3, $4),
              ($1, $2, 'Switchgear', null, false, $3, $4)
       on conflict do nothing`,
      [actor.orgId, projectId, "Summit package sheet (synthetic fixture)", actor.userId]);
  });

  const existing = await getPool().query<{ id: string }>(
    "select id from gc_forecast_baselines where org_id = $1 and project_id = $2", [actor.orgId, projectId]);
  if (existing.rowCount) return { projectId, seeded: false as const };

  const store = getObjectStore();
  const { review } = await ingestSyntheticFixture(store, actor, mailbox, summitFixture(mailboxAddress));
  await decideIntake(actor, review.id, { kind: "link", projectId, proposalSha256: review.proposalSha256,
    reason: "Synthetic demo: project name and job reference match the fictional project." });
  const approvedSha = (await getInquiryReview(actor, review.id)).sha256;
  if (!approvedSha) throw new Error("Synthetic inquiry was not ready for approval");
  const inquiryId = await approveInquiry(actor, review.id, approvedSha);
  const dispatched = await dispatchNextInquiry(actor);
  if (dispatched?.status !== "provider_accepted") throw new Error("The synthetic simulator did not accept the inquiry");
  const inquiry = await getInquiryReview(actor, review.id);
  if (!inquiry.receipt || !inquiry.envelope || !inquiry.finishedAt) throw new Error("Synthetic inquiry receipt is missing");
  const receipt = inquiry.receipt;
  const envelope = inquiry.envelope;

  const first = tradeReply({
    messageId: `summit-reply-1-${mailbox}`, threadId: receipt.threadId, inquiryMessageId: receipt.messageId,
    inquiryId: receipt.inquiryId, priorMessageId: null, sender: envelope.recipient.email,
    recipient: envelope.sender.address, leadWeeks: 34,
    receivedAt: new Date(inquiry.finishedAt.getTime() + 60_000).toISOString(),
  });
  await ingestSyntheticTradeReply(store, actor, mailbox, first);
  const initialRegister = await getInquiryRegister(actor, review.id);
  if (!initialRegister) throw new Error("The synthetic reply did not reach the register");

  const steelBase = await createForecastBaseline(actor, projectId, {
    inquiryId, packageCode: "steel", baseline: summitSteelBaseline,
    reason: "Synthetic planning basis: 16-week design phase plus a 34-week assumed lead.",
  });
  const deckBase = await createForecastBaseline(actor, projectId, {
    inquiryId, packageCode: "metal_deck", baseline: summitDeckBaseline,
    reason: "Synthetic planning basis with an unresolved roof dependency.",
  });
  const firstRevision = await appendForecastRevision(actor, projectId, steelBase.id, {
    replyId: initialRegister.current.id, snapshotSha256: canonicalHash(initialRegister.current.register_snapshot),
    priorRevisionId: null, reason: "Accept the fictional 34-week steel estimate.",
  });
  await appendForecastRevision(actor, projectId, deckBase.id, {
    replyId: initialRegister.current.id, snapshotSha256: canonicalHash(initialRegister.current.register_snapshot),
    priorRevisionId: null, reason: "Accept the fictional metal deck estimate; the roof dependency stays unknown.",
  });

  const participant = await authorizeSyntheticFollowupParticipant(actor, projectId, inquiryId, approvedSha);
  const draft = await createDecisionDraft(actor, projectId, steelBase.id, {
    forecastRevisionId: firstRevision.id, priorDraftId: null, participantId: participant.id, ownerId: actor.userId,
    selection: "Ask the same fictional supplier for a revised steel lead time",
    objective: "Obtain a cited release-to-delivery lead once submittals are approved",
    subject: "Summit Office Development · revised steel lead time",
    body: "The recorded estimate places steel at project week 50, two weeks past the week 48 need-by. Please confirm a revised lead time and the basis it depends on.",
  });
  await approveDecisionDraft(actor, projectId, steelBase.id, draft.id, draft.sha256);
  const attempt = await queueFollowupAttempt(actor, projectId, steelBase.id, draft.id);
  const sent = await dispatchFollowupAttempt(actor, projectId, attempt.id);
  if (sent?.status !== "provider_accepted") throw new Error("The synthetic simulator did not accept the follow-up");

  const second = tradeReply({
    messageId: `summit-reply-2-${mailbox}`, threadId: receipt.threadId, inquiryMessageId: receipt.messageId,
    inquiryId: receipt.inquiryId, priorMessageId: initialRegister.current.provider_message_id,
    sender: envelope.recipient.email, recipient: envelope.sender.address, leadWeeks: 40,
    receivedAt: new Date(Date.now() + 60_000).toISOString(),
  });
  await ingestSyntheticTradeReply(store, actor, mailbox, second);
  const revisedRegister = await getInquiryRegister(actor, review.id);
  if (!revisedRegister) throw new Error("The revised synthetic reply did not reach the register");
  const secondRevision = await appendForecastRevision(actor, projectId, steelBase.id, {
    replyId: revisedRegister.current.id, snapshotSha256: canonicalHash(revisedRegister.current.register_snapshot),
    priorRevisionId: firstRevision.id, reason: "Accept the revised fictional 40-week steel estimate.",
  });
  await closeFollowup(actor, projectId, attempt.id, { resolution: "resolved",
    reason: "The matched reply cited a revised lead and its accepted revision is recorded." });

  return { projectId, intakeId: review.id, baselineId: steelBase.id, deckBaselineId: deckBase.id,
    revisionIds: [firstRevision.id, secondRevision.id], attemptId: attempt.id, seeded: true as const };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadLocalEnv();
  try {
    const result = await seedSummitWorkspace();
    console.log(result.seeded
      ? `Seeded fictional GC workspace for Summit Office Development: /projects/${result.projectId}/gc`
      : `Fictional GC workspace already seeded: /projects/${result.projectId}/gc`);
  } finally {
    await closePool();
  }
}
