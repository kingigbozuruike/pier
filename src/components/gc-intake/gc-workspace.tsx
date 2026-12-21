import { AlertTriangle, ArrowLeft, Ban, CircleCheck, Clock, Download, FileText, ShieldAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, Callout, Card, CardHeader, EmptyState, formatDateTime, PageHeader, type Tone } from "@/components/ui";
import { LiveDraftActions, type LiveActionPolicyView, type LiveDraft } from "@/components/gc-intake/live-actions";
import { LiveIntakes } from "@/components/gc-intake/live-intakes";
import { ProjectInbox } from "@/components/gc-intake/live-inbox";
import { LiveReplyStepRows } from "@/components/gc-intake/live-replies";
import { LiveSteps } from "@/components/gc-intake/live-steps";
import { ResearchNotes } from "@/components/gc-intake/research-notes";
import type { ActionState } from "@/server/action-state";
import { comparisonNote } from "@/server/gc-intake/supplier-comparison";
import { assessRecordedAlternatives } from "@/server/gc-intake/workspace-alternatives";
import { packageCountLine } from "@/server/gc-intake/workspace-summary";
import type { LiveInboxItemView } from "@/server/gc-intake/live-inbox";
import type {
  GcAuditEntry, GcPackageView, GcRevisionView, GcWorkspace,
} from "@/server/gc-intake/workspace-read-model";
import type { ReplyClock } from "@/server/gc-intake/reply-clock";
import type { GcFollowupState, GcPackageStatus } from "@/server/gc-intake/workspace-summary";
import type { ReplyFact } from "@/server/gc-intake/reply-facts";
import type { StoredResearchNote } from "@/server/gc-intake/web-research";
import type { SourcePointer } from "@/server/gc-intake/proposal";

const week = (value: number) => `week ${value}`;
const readinessLabels: Record<string, string> = {
  not_started: "not started", schematic: "schematic", design_development: "design development",
  ready_for_pricing: "ready for pricing",
};
/** The document line and the required-on-site date a register row carries, when it came from a reading. */
function CitedLine({ pkg }: { pkg: GcPackageView }) {
  if (!pkg.cited) return null;
  const parts = [
    pkg.cited.dependsOn ? `depends on ${pkg.cited.dependsOn}` : null,
    pkg.cited.readiness ? readinessLabels[pkg.cited.readiness] ?? pkg.cited.readiness : null,
  ].filter(Boolean);
  return <span className="block text-xs text-muted">
    {pkg.sourceLabel}{parts.length ? ` · ${parts.join(" · ")}` : ""}
  </span>;
}
function needByText(pkg: GcPackageView) {
  if (pkg.needByWeek != null) return week(pkg.needByWeek);
  if (pkg.cited?.needByDate) return `${pkg.cited.needByDate} · no project week`;
  return "Not recorded";
}
const weeks = (value: number) => `${value} ${value === 1 ? "week" : "weeks"}`;
const shortDigest = (value: string) => `${value.slice(0, 8)}…${value.slice(-8)}`;

const statusMeta: Record<GcPackageStatus, { label: string; tone: Tone; Icon: typeof AlertTriangle }> = {
  exposed: { label: "Exposed", tone: "danger", Icon: AlertTriangle },
  unknown: { label: "Unknown", tone: "warning", Icon: ShieldAlert },
  conditional: { label: "Conditional", tone: "info", Icon: Clock },
  on_time: { label: "On time", tone: "success", Icon: CircleCheck },
  not_interpreted: { label: "Not yet interpreted", tone: "neutral", Icon: FileText },
  expired: { label: "Expired", tone: "neutral", Icon: Ban },
};

const followupStageLabels: Record<GcFollowupState, string> = {
  not_sent: "Not sent — attempt queued or in progress",
  open_send_failed_or_uncertain: "Send failed or outcome unknown — do not resend",
  awaiting_reply: "Awaiting reply",
  reply_matched_forecast_unreviewed: "Reply matched — forecast not accepted",
  ready_to_close: "Evidence suggests ready to close",
  closed: "Closed",
};

const entityLabels: Record<string, string> = {
  gc_intake: "Intake",
  gc_inquiry: "Trade inquiry",
  gc_trade_reply: "Trade reply",
  gc_forecast_baseline: "Forecast baseline",
  gc_forecast_revision: "Forecast revision",
  gc_followup_participant: "Follow-up participant",
  gc_decision_draft: "Follow-up decision",
  gc_followup_attempt: "Follow-up attempt",
};

const digestLabels: Record<string, string> = {
  payloadSha256: "Approved payload digest",
  approvalSha256: "Approval digest",
  snapshotSha256: "Reply snapshot digest",
  envelopeSha256: "Envelope digest",
};

const auditLabels: Record<string, string> = {
  "gc_inquiry.drafted": "Inquiry drafted",
  "gc_inquiry.approved": "Inquiry approved",
  "gc_inquiry.provider_accepted": "Inquiry send recorded",
  "gc_inquiry.uncertain": "Inquiry delivery unknown",
  "gc_trade_reply.matched": "Reply matched",
  "gc_forecast.baseline_created": "Forecast baseline recorded",
  "gc_forecast.revision_accepted": "Forecast revision accepted",
  "gc_followup.test_participant_authorized": "Follow-up participant authorized",
  "gc_decision.drafted": "Follow-up decision drafted",
  "gc_decision.approved": "Follow-up decision approved",
  "gc_followup.queued": "Follow-up attempt queued",
  "gc_followup.provider_accepted": "Follow-up send recorded",
  "gc_followup.invalidated": "Follow-up attempt invalidated",
  "gc_followup.uncertain": "Follow-up delivery unknown",
  "gc_followup.closed": "Follow-up closed",
};

function codeText(pkg: GcPackageView) {
  if (pkg.code && pkg.codeVerified) return `Code ${pkg.code}`;
  return pkg.code ? "No package code · sheet label only" : "No package code";
}

function draftStatus(raw: string): LiveDraft["status"] {
  const known: LiveDraft["status"][] = ["draft", "approved", "sending", "provider_accepted", "uncertain", "thread_mismatch", "expired"];
  return known.includes(raw as LiveDraft["status"]) ? raw as LiveDraft["status"] : "uncertain";
}

function LivePilotCard({ pkg, actions, detected, expiresAt, asOf, projectId }: {
  pkg: GcPackageView; actions: GcLiveActionSet;
  /** Replies Pier found on this package's inquiry thread. */
  detected: LiveInboxItemView[];
  expiresAt: Date | null; asOf: Date; projectId: string }) {
  const inquiry = pkg.inquiry;
  const followup = pkg.followup;
  const decision = pkg.decision;
  const expires = inquiry?.expiresAt ?? expiresAt;
  const expired = expires ? expires.getTime() <= asOf.getTime() : false;
  return <Card>
    <CardHeader title={`${pkg.name} · Live Gmail pilot actions`}
      description={expired ? "The pilot rows for this package have expired; no approval or send is possible."
        : "Exact approval and the existing live-gated send. Each action rechecks the digest, recipient and pinned basis."} />
    <div className="space-y-4 p-4 text-sm">
      {inquiry ? <section>
        <h3 className="font-semibold">Initial inquiry</h3>
        {inquiry.envelope ? <p className="text-xs text-muted">
          {inquiry.envelope.package ? `Package ${inquiry.envelope.package.code} · ` : ""}
          Recipient {inquiry.envelope.counterparty ? `${inquiry.envelope.counterparty.company} (${inquiry.envelope.counterparty.trade}) ·`
            : ""} {inquiry.envelope.to} · subject “{inquiry.envelope.subject}” · see the exact message
        </p>
          : <p className="text-xs text-muted">The exact message is no longer retained.</p>}
        <div className="mt-2"><LiveDraftActions draft={{
          kind: "inquiry", refId: inquiry.id, sha256: inquiry.sha256, status: expired || inquiry.expired ? "expired" : inquiry.status,
          recipient: inquiry.envelope?.to ?? "Not retained", subject: inquiry.envelope?.subject ?? "Not retained",
          body: inquiry.envelope?.bodyText ?? "",
          pinned: inquiry.registerReviewed ? "Reviewed Gmail register" : "Gmail proposal (unreviewed)",
          receipt: inquiry.sent?.messageId ?? null,
          attachments: inquiry.envelope?.attachments?.map((item) => `${item.filename} · ${item.contentType}`) ?? [],
        }} policy={actions.policy} approve={actions.approve} send={actions.send} /></div>
      </section> : null}
      {!decision && !expired ? <p className="text-xs text-muted">
        No follow-up yet. It needs a reviewed reply and an accepted forecast revision first; recording a pilot reply stays a
        guarded operator step, not a browser action.
      </p> : null}
      {decision && followup ? <section>
        <h3 className="font-semibold">Follow-up</h3>
        <p className="text-xs text-muted">Pinned forecast revision {(followup.pinnedForecastRevisionId ?? followup.forecastRevisionId)?.slice(0, 8) ?? "not recorded"} ·
          exact payload digest frozen</p>
        <div className="mt-2"><LiveDraftActions draft={{
          kind: "followup", refId: decision.id, sha256: decision.payloadSha256, status: expired ? "expired" : draftStatus(followup.status),
          recipient: decision.payload.participant.email, subject: decision.payload.subject, body: decision.payload.body,
          pinned: `Forecast revision ${(followup.pinnedForecastRevisionId ?? followup.forecastRevisionId)?.slice(0, 8) ?? "not recorded"}`,
          receipt: followup.providerMessageId,
        }} policy={actions.policy} approve={actions.approve} send={actions.send} /></div>
        {followup.status === "provider_accepted" ? <a className="mt-2 inline-flex items-center gap-1.5 text-xs text-link hover:underline"
          download href={`/projects/${projectId}/gc/live/followups/${followup.attemptId}/export`}>
          <Download aria-hidden="true" className="size-3.5" /> Export this follow&#39;up evidence CSV</a> : null}
      </section> : null}
      {pkg.comparison ? <section>
        <h3 className="font-semibold">Prices across counterparties</h3>
        {pkg.comparison.state === "comparable" ? <>
          <ul className="mt-1 space-y-1 text-xs">
            {pkg.comparison.offers.map((offer) => <li key={offer.inquiryId}>
              <span className="font-medium">{offer.amount} {offer.currency}</span> {offer.basis}
              {" · "}{offer.counterparty.company}{" · "}{offer.counterparty.trade}
              {offer.leadWeeks === null ? "" : ` · lead ${offer.leadWeeks} weeks`}
              {" · "}<span className="text-muted">{offer.counterparty.address} · contact {offer.counterparty.id}</span>
              {offer.quote ? <span className="block text-muted">“{offer.quote}”{offer.location ? ` · ${offer.location}` : ""}</span> : null}
            </li>)}
          </ul>
          <p className="mt-1 text-xs text-muted">Lowest is {pkg.comparison.lowest.amount} {pkg.comparison.currency}
            {" "}{pkg.comparison.basis}; the spread is {pkg.comparison.spread}. {pkg.comparison.note}</p>
        </> : pkg.comparison.state === "incomparable" ? <>
          <p className="mt-1 text-xs text-muted">{pkg.comparison.reason}</p>
          <ul className="mt-1 space-y-1 text-xs">
            {pkg.comparison.offers.map((offer) => <li key={offer.inquiryId}>
              <span className="font-medium">{offer.counterparty.company}</span> ({offer.counterparty.id}) states{" "}
              {offer.amount} {offer.currency} {offer.basis}
              {offer.quote ? <span className="block text-muted">“{offer.quote}”{offer.location ? ` · ${offer.location}` : ""}</span> : null}
            </li>)}
          </ul>
          <p className="mt-1 text-xs text-muted">{comparisonNote}</p>
        </> : <p className="mt-1 text-xs text-muted">{pkg.comparison.reason}</p>}
      </section> : null}
      {pkg.steps && actions.step ? <LiveSteps steps={pkg.steps} refId={pkg.inquiry?.id ?? pkg.id}
        enabled={!expired && actions.policy.approve} reason={actions.policy.reason} action={actions.step}
        members={actions.members ?? []} /> : null}
      {pkg.steps && actions.step && actions.inspect ? <LiveReplyStepRows steps={pkg.steps}
        canReview={!expired && actions.policy.approve} canRecord={!expired && actions.policy.interpret && actions.readEnabled}
        reviewReason={actions.policy.reason}
        recordReason={!actions.readEnabled ? "Recording a reply needs the mail read gate as well." : actions.model.reason}
        ledgerMicros={actions.model.ledgerMicros}
        action={actions.step} inspect={actions.inspect} detected={detected} inbox={actions.inbox} /> : null}
      {expired ? null : !actions.policy.approve ? <p className="text-xs text-muted">
        Nothing here is enabled: the operator has not opened the local Gmail live-test gate for this workspace.
      </p> : !actions.policy.send ? <p className="text-xs text-muted">
        Live send stays closed until the operator also opens the mail read and send gates and configures the protected
        trade directory whose approved contacts are the only test recipients. Approval never sends on its own.
      </p> : null}
    </div>
  </Card>;
}

function StatusBadge({ status }: { status: GcPackageStatus }) {
  const { label, tone, Icon } = statusMeta[status];
  return <Badge tone={tone}><Icon aria-hidden="true" className="mr-1 size-3" />{label}</Badge>;
}

function Digests({ entries }: { entries: { label: string; value: string }[] }) {
  if (!entries.length) return null;
  return <details className="mt-1 text-xs text-muted">
    <summary className="cursor-pointer text-link">Show full digests</summary>
    <ul className="mt-1 space-y-1">{entries.map((entry) => <li key={`${entry.label}:${entry.value}`}>
      {entry.label}: <code className="break-all">{entry.value}</code>
    </li>)}</ul>
  </details>;
}

export interface GcLiveActionSet {
  /** Why the inbox has no project rule to recognise project mail by, when it has none. */
  inboxRuleNote?: string | null;
  approve: (state: ActionState, form: FormData) => Promise<ActionState>;
  send: (state: ActionState, form: FormData) => Promise<ActionState>;
  step?: (state: ActionState, form: FormData) => Promise<ActionState>;
  inspect?: (state: ActionState, form: FormData) => Promise<ActionState>;
  /** Projects the operator may link an intake to, shown by name and job reference. */
  linkableProjects?: { id: string; name: string; jobReference: string | null }[];
  /** Project members who can be asked for an internal confirmation. */
  members?: { id: string; name: string }[];
  /** The project inbox: check the mailbox, review one admitted message, record it, decide it. */
  inbox?: {
    check: (state: ActionState, form: FormData) => Promise<ActionState>;
    inspect: (state: ActionState, form: FormData) => Promise<ActionState>;
    record: (state: ActionState, form: FormData) => Promise<ActionState>;
    /** A reply Pier detected on an inquiry thread: review it and record it from its own evidence. */
    inspectReply: (state: ActionState, form: FormData) => Promise<ActionState>;
    recordReply: (state: ActionState, form: FormData) => Promise<ActionState>;
  };
  /** Body-only live intake: the recorded intake list and its create/link/reject decision. */
  intake?: { decide: (state: ActionState, form: FormData) => Promise<ActionState> };
  model: { enabled: boolean; reason: string; ledgerMicros: number | null };
  readEnabled: boolean;
  policy: LiveActionPolicyView;
}

export interface ResearchPanelView {
  notes: StoredResearchNote[]; enabled: boolean; reason: string; canAct: boolean; projectId: string;
  costMicros: number | null;
  run: (state: ActionState, form: FormData) => Promise<ActionState>;
  review: (state: ActionState, form: FormData) => Promise<ActionState>;
}

export function GcWorkspaceView({ workspace, attentionOnly, liveActions, liveHref, registerHref, prepareHref, research }: {
  workspace: GcWorkspace; attentionOnly: boolean; liveActions?: GcLiveActionSet; liveHref?: string;
  /** Where this adapters own register CSV lives; the canonical route is the default. */
  registerHref?: string;
  /** The screen that drafts trade inquiries from this project's cited packages. */
  prepareHref?: string;
  research?: ResearchPanelView;
}) {
  const base = `/projects/${workspace.project.id}/gc`;
  const anchor = workspace.packages.find((pkg) => pkg.baseline)?.baseline?.baseline.timeBasis.origin;
  const sourceNote = [...new Set(workspace.packages.map((pkg) => pkg.sourceLabel))].join(" · ");
  const decisionPackages = workspace.packages.filter((pkg) => pkg.baseline);
  // The replies Pier detected, under the inquiry each one answers.
  const repliesByInquiry = new Map<string, LiveInboxItemView[]>();
  for (const item of workspace.liveInbox?.items ?? []) {
    if (item.kind !== "inquiry_reply" || !item.reply) continue;
    repliesByInquiry.set(item.reply.inquiryId, [...(repliesByInquiry.get(item.reply.inquiryId) ?? []), item]);
  }
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow={<Link href={`/projects/${workspace.project.id}`} className="mb-2 inline-flex items-center gap-1.5 rounded-sm font-medium text-link hover:underline">
          <ArrowLeft aria-hidden="true" className="size-3.5" /> Project
        </Link>}
        title="GC procurement workspace"
        description={<>{workspace.project.name}{workspace.project.jobReference ? <> · Job <span className="font-mono break-all">{workspace.project.jobReference}</span></> : null}</>}
        actions={(workspace.packages.length || liveHref) ? <div className="flex flex-wrap items-center gap-2">
          {liveHref ? <Link href={liveHref} className="btn btn-secondary">Live pilot</Link> : null}
          {prepareHref ? <Link href={prepareHref} className="btn btn-primary">Prepare trade inquiries</Link> : null}
          {workspace.packages.length && (workspace.transport !== "live" || registerHref) ? <a className="btn btn-secondary" download
            href={registerHref ?? `${base}/register`}>
            <Download aria-hidden="true" className="size-4" /> Export CSV
          </a> : null}
        </div> : undefined}
      />
      <Callout tone="info" title="Project register">
        These packages come from this project&rsquo;s own documents and records; no supplier, spend or purchase
        is connected.{" "}
        {workspace.transport === "live" ? <>
          Mail goes through <strong>Gmail</strong> — a real email goes only to an approved trade directory
          contact&rsquo;s address on the pilot allowlist, and nothing is sent until the separate send step after an
          exact approval.
        </> : <>
          Mail is <strong>recorded in Pier only</strong> — no email is delivered.
        </>}{" "}
        Supplier statements are unverified assertions, not commitments or confirmed capacity.
        {workspace.packages.length && workspace.packages.every((pkg) => pkg.cited) ? " Source: this project's documents." : workspace.label ? ` Source: ${workspace.label}.` : null}
      </Callout>
      {workspace.transport === "live" && workspace.expiresAt ? <Callout tone="warning" title="Live pilot rows expire">
        These records are deleted after {formatDateTime(workspace.expiresAt)}; nothing is copied into the product tables.
        {" "}<details className="mt-1">
          <summary className="cursor-pointer text-link">What happens after that</summary>
          <p className="mt-1">The register shows <strong>Expired</strong> and no forecast. The CSV you export is the
            evidence: it carries these rows, and its retention is yours to manage.</p>
        </details>
      </Callout> : null}
      {liveActions?.inbox && workspace.liveInbox ? <ProjectInbox inbox={workspace.liveInbox} asOf={workspace.asOf}
        canCheck={liveActions.readEnabled} checkReason={liveActions.policy.reason}
        canRecord={liveActions.policy.interpret && liveActions.readEnabled} ruleNote={liveActions.inboxRuleNote}
        recordReason={liveActions.model.reason} ledgerMicros={liveActions.model.ledgerMicros}
        action={liveActions.inbox.check} inspect={liveActions.inbox.inspect} record={liveActions.inbox.record} /> : null}
      <section id="register" aria-labelledby="register-heading" className="space-y-3 scroll-mt-24">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="register-heading" className="text-lg font-semibold">Register</h2>
            <p className="text-sm text-muted">{packageCountLine(workspace.packages)}</p>
            {anchor ? <p className="text-xs text-muted">Project weeks · Project week 1 = {anchor}.</p> : null}
            {sourceNote ? <p className="text-xs text-muted">Package names come from {sourceNote}.</p> : null}
          </div>
          <Link href={attentionOnly ? base : `${base}?filter=attention`} className="btn btn-secondary" scroll={false}>
            {attentionOnly ? "Show all packages" : "Needs attention only"}
          </Link>
        </div>
        {workspace.packages.length ? <>
          <PackageTable packages={workspace.packages} />
          <PackageCards packages={workspace.packages} />
        </> : <Card><EmptyState title="No packages in the register">
          {attentionOnly ? "No package needs attention right now."
            : workspace.transport === "live" && prepareHref
              ? "Packages appear here once you prepare their trade inquiries. Use Prepare trade inquiries above."
              : workspace.proposedFromDocuments
              ? `${workspace.proposedFromDocuments.count} package${workspace.proposedFromDocuments.count === 1 ? " is" : "s are"} proposed from this project's documents and cited line by line. Open the documents to review them, then read the documents once more to put them in this register.`
              : "Read this project's documents to propose packages, or add a material package from the project page."}
        </EmptyState>
        {!attentionOnly && workspace.proposedFromDocuments ? <div className="border-t border-divider px-4 py-3">
          <Link href={workspace.proposedFromDocuments.intakeHref} className="btn btn-primary">
            Review the cited packages
          </Link>
        </div> : null}</Card>}
      </section>
      {decisionPackages.map((pkg) => <DecisionDetail key={pkg.id} pkg={pkg} transport={workspace.transport} />)}
      {liveActions?.intake ? <LiveIntakes intakes={workspace.liveIntakes ?? []}
        rejected={workspace.rejectedIntakes ?? []} attachmentsEnabled={liveActions.policy.attachments}
        documentsEnabled={liveActions.policy.documents}
        projects={liveActions.linkableProjects ?? []}
        canAct={liveActions.policy.approve} canRecord={liveActions.policy.interpret && liveActions.readEnabled}
        reason={liveActions.policy.reason} recordReason={liveActions.model.reason}
        ledgerMicros={liveActions.model.ledgerMicros} decide={liveActions.intake.decide} /> : null}
      {liveActions ? workspace.packages.filter((pkg) => pkg.inquiry || pkg.decision).map((pkg) =>
        <LivePilotCard key={`live-${pkg.id}`} pkg={pkg} actions={liveActions}
          detected={repliesByInquiry.get(pkg.inquiry?.id ?? "") ?? []}
          expiresAt={workspace.expiresAt} asOf={workspace.asOf} projectId={workspace.project.id} />) : null}
      {research ? <ResearchNotes notes={research.notes} enabled={research.enabled} reason={research.reason}
        canAct={research.canAct} projectId={research.projectId} run={research.run} review={research.review}
        costMicros={research.costMicros} /> : null}
      <ProjectAudit audit={workspace.audit} projectId={workspace.project.id} />
    </div>
  );
}

function PackageTable({ packages }: { packages: GcPackageView[] }) {
  return <div className="hidden min-[960px]:block">
    <table className="w-full border-collapse text-sm">
      <caption className="sr-only">Package register: baseline, need-by and current forecast stay separate</caption>
      <thead>
        <tr className="border-b border-divider text-left text-xs text-muted">
          <th scope="col" className="py-2 pr-3 font-medium">Package</th>
          <th scope="col" className="py-2 pr-3 font-medium">Status</th>
          <th scope="col" className="py-2 pr-3 font-medium">Assumed baseline</th>
          <th scope="col" className="py-2 pr-3 font-medium">Need-by</th>
          <th scope="col" className="py-2 pr-3 font-medium">Current forecast</th>
          <th scope="col" className="py-2 pr-3 font-medium">Variance to need-by</th>
          <th scope="col" className="py-2 pr-3 font-medium">Basis</th>
          <th scope="col" className="py-2 pr-3 font-medium">Reply clock</th>
          <th scope="col" className="py-2 pr-3 font-medium">Next action and owner</th>
          <th scope="col" className="py-2 font-medium"><span className="sr-only">Decision detail</span></th>
        </tr>
      </thead>
      <tbody className="divide-y divide-divider">
        {packages.map((pkg) => <tr key={pkg.id} className="align-top">
          <th scope="row" className="py-3 pr-3 text-left font-medium">
            <span className="block">{pkg.name}</span>
            <span className="block text-xs font-normal text-muted">{codeText(pkg)}</span>
            <CitedLine pkg={pkg} />
          </th>
          <td className="py-3 pr-3"><StatusBadge status={pkg.status} /></td>
          <td className="py-3 pr-3"><BaselineCell pkg={pkg} /></td>
          <td className="py-3 pr-3">{needByText(pkg)}</td>
          <td className="py-3 pr-3"><ForecastCell pkg={pkg} /></td>
          <td className="py-3 pr-3"><VarianceCell pkg={pkg} /></td>
          <td className="py-3 pr-3"><BasisCell pkg={pkg} /></td>
          <td className="py-3 pr-3"><ClockCell pkg={pkg} /></td>
          <td className="py-3 pr-3"><NextActionCell pkg={pkg} /></td>
          <td className="py-3">{pkg.baseline ? <Link href={`#decision-${pkg.id}`}
            className="inline-flex min-h-11 items-center text-link underline underline-offset-2 pointer-coarse:min-h-11">View decision</Link>
            : <span className="text-xs text-muted">No decision</span>}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function PackageCards({ packages }: { packages: GcPackageView[] }) {
  return <ul className="space-y-3 min-[960px]:hidden">
    {packages.map((pkg) => <li key={pkg.id}>
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-divider px-4 py-3">
          <div className="min-w-0">
            <h3 className="font-semibold wrap-anywhere">{pkg.name}</h3>
            <p className="text-xs text-muted">{codeText(pkg)}</p>
            <CitedLine pkg={pkg} />
          </div>
          <StatusBadge status={pkg.status} />
        </div>
        <dl className="grid grid-cols-1 gap-3 p-4 text-sm">
          <CardCell label="Assumed baseline"><BaselineCell pkg={pkg} /></CardCell>
          <CardCell label="Need-by">{needByText(pkg)}</CardCell>
          <CardCell label="Current forecast"><ForecastCell pkg={pkg} /></CardCell>
          <CardCell label="Variance to need-by"><VarianceCell pkg={pkg} /></CardCell>
          <CardCell label="Basis"><BasisCell pkg={pkg} /></CardCell>
          <CardCell label="Reply clock"><ClockCell pkg={pkg} /></CardCell>
          <CardCell label="Next action and owner"><NextActionCell pkg={pkg} /></CardCell>
        </dl>
        {pkg.baseline ? <div className="px-4 pb-4">
          <Link href={`#decision-${pkg.id}`} className="inline-flex min-h-11 items-center text-link underline underline-offset-2">View decision</Link>
        </div> : null}
      </Card>
    </li>)}
  </ul>;
}

function CardCell({ label, children }: { label: string; children: ReactNode }) {
  return <div className="min-w-0"><dt className="text-xs text-muted">{label}</dt><dd className="wrap-anywhere">{children}</dd></div>;
}

function BaselineCell({ pkg }: { pkg: GcPackageView }) {
  if (!pkg.baseline) return <span className="text-muted">Not interpreted</span>;
  const baseline = pkg.baseline.baseline;
  return <>
    <span className="font-medium">{pkg.current?.result.baselineWeek != null ? week(pkg.current.result.baselineWeek) : "Not calculated"}</span>
    <span className="block text-xs text-muted">{weeks(baseline.originalLeadWeeks.value)} lead · calculated from original inputs</span>
  </>;
}

function ForecastCell({ pkg }: { pkg: GcPackageView }) {
  if (pkg.status === "not_interpreted") return <span className="text-muted">Not yet interpreted</span>;
  if (pkg.status === "expired") return <span className="text-muted">Expired — source evidence unavailable</span>;
  const forecast = pkg.current?.result.forecast;
  if (!forecast) {
    const reason = pkg.current?.result.unknowns[0];
    return <>
      <span className="font-medium">Unknown</span>
      {reason ? <span className="block text-xs text-muted">needs {reason.charAt(0).toLowerCase()}{reason.slice(1)}</span> : null}
    </>;
  }
  const dependency = pkg.baseline?.baseline.dependency;
  return <>
    <span className="font-medium">{week(forecast.week)}{pkg.status === "conditional" && dependency?.kind === "overlap" ? ` if ${weeks(dependency.weeks)} overlap` : ""}</span>
    <span className="block text-xs text-muted">Calculated from selected inputs</span>
  </>;
}

function VarianceCell({ pkg }: { pkg: GcPackageView }) {
  const forecast = pkg.current?.result.forecast;
  if (!forecast) return pkg.status === "not_interpreted" ? <span className="text-muted">Not interpreted</span> : <span className="text-muted">Unknown</span>;
  if (forecast.weeksBeyondNeed === 0) return <>
    <span className="font-medium">0 weeks</span>
    <span className="block text-xs text-muted">on or before need</span>
  </>;
  return <>
    <span className="font-medium">+{forecast.weeksBeyondNeed} weeks</span>
    <span className="block text-xs text-muted">{weeks(forecast.weeksBeyondNeed)} past need</span>
  </>;
}

function BasisCell({ pkg }: { pkg: GcPackageView }) {
  if (!pkg.current) return <span className="text-muted">{pkg.status === "not_interpreted" ? "No source-backed facts" : "No accepted evidence"}</span>;
  const certainty = pkg.current.evidence.certainty;
  const attachments = pkg.current.sources.filter((source) => source.role === "attachment").length;
  return <>
    <span>{certainty.state === "found" ? (certainty.value === "commitment" ? "Commitment" : "Estimate") : "Certainty not provided"}</span>
    <span className="block text-xs text-muted">{attachments} {attachments === 1 ? "source" : "sources"} · unverified</span>
  </>;
}

function clockBadge(clock: ReplyClock): { label: string; tone: Tone } | null {
  if (clock.state === "awaiting") return { label: "Awaiting reply", tone: "info" };
  if (clock.state === "overdue") return { label: "Overdue", tone: "danger" };
  if (clock.state === "received") {
    // A reply that arrived after the return-by date is late, not on time; the text says by how much.
    return clock.daysBeforeReturnBy !== null && clock.daysBeforeReturnBy < 0
      ? { label: "Reply received late", tone: "warning" } : { label: "Reply received", tone: "success" };
  }
  return clock.state === "nothing_sent" ? { label: "Nothing sent", tone: "neutral" } : null;
}

function ClockCell({ pkg }: { pkg: GcPackageView }) {
  const badge = clockBadge(pkg.clock);
  return <>
    {badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : null}
    <span className="block text-xs text-muted">{pkg.clock.text}</span>
  </>;
}

function NextActionCell({ pkg }: { pkg: GcPackageView }) {
  return <>
    <span>{pkg.nextAction}</span>
    <span className="block text-xs text-muted">{pkg.decision?.payload.ownerName ?? "No owner recorded"}</span>
  </>;
}

function DecisionDetail({ pkg, transport }: { pkg: GcPackageView; transport: GcWorkspace["transport"] }) {
  const { baseline, current, prior } = pkg;
  if (!baseline) return null;
  const basis = baseline.baseline;
  const alternatives = assessRecordedAlternatives(basis, pkg.revisions.map((revision, index) => ({
    id: revision.id,
    label: index === pkg.revisions.length - 1 ? "Current supplier statement" : "Earlier supplier statement",
    evidence: revision.evidence,
  })));
  const forecast = current?.result.forecast ?? null;
  return <section id={`decision-${pkg.id}`} aria-labelledby={`decision-heading-${pkg.id}`} className="space-y-3 scroll-mt-24">
    <Link href="#register" className="inline-flex min-h-11 items-center text-link underline underline-offset-2">Back to register</Link>
    <div className="flex flex-wrap items-center gap-2">
      <h2 id={`decision-heading-${pkg.id}`} className="text-lg font-semibold wrap-anywhere">{pkg.name} · Decision detail</h2>
      <StatusBadge status={pkg.status} />
    </div>
    <Card>
      <CardHeader title="What changed" description="The accepted reply and its effect, against need-by and the request's own return-by date." />
      <div className="space-y-2 p-4 text-sm">
        <p className="text-xs text-muted">{pkg.clock.text}{pkg.clock.returnBy ? ` · return by ${pkg.clock.returnBy}` : ""}</p>
        {current ? <p>
          Reply received {formatDateTime(current.reply.receivedAt)} from {current.reply.senderAddress} ·{" "}
          <Link className="text-link underline underline-offset-2" href={current.reply.href}>View the source reply and attachments</Link>{" "}
          · reply <code className="text-xs">{current.replyId.slice(0, 8)}</code>
        </p> : <p className="text-muted">No accepted supplier evidence for this package.</p>}
        <p className="font-medium">
          {prior?.result.forecast ? week(prior.result.forecast.week) : prior ? "Unknown" : "No prior forecast"} →{" "}
          {forecast ? week(forecast.week) : "Unknown"}{" "}
          · {forecast ? (forecast.weeksBeyondNeed ? `${weeks(forecast.weeksBeyondNeed)} past need` : "on or before need") : "no variance shown"}
          {current?.result.changeFromPreviousWeeks != null
            ? ` · ${weeks(Math.abs(current.result.changeFromPreviousWeeks))} ${current.result.changeFromPreviousWeeks > 0 ? "later" : "earlier"} than before`
            : ""}
        </p>
        {current?.result.unknowns.length ? <div>
          <h3 className="text-sm font-semibold">Unknown, still open</h3>
          <ul className="mt-1 list-disc pl-5 text-sm">{current.result.unknowns.map((unknown) => <li key={unknown}>{unknown}</li>)}</ul>
        </div> : null}
      </div>
    </Card>
    <Card>
      <details className="group">
        <summary className="cursor-pointer list-none border-b border-divider px-4 py-4 text-base font-semibold">
          Calculation <span className="text-sm font-normal text-muted">· inputs, relationship and assumptions</span>
        </summary>
        <div className="space-y-3 p-4 text-sm">
          <dl className="grid gap-3 min-[640px]:grid-cols-2">
            <CalculationInput label="Start" value={basis.startWeek} kind={basis.startWeek.kind} source={null} suffix="week" />
            <CalculationInput label="Need-by" value={basis.requiredWeek} kind={basis.requiredWeek.kind} source={null} suffix="week" />
            <CalculationInput label="Original lead time" value={basis.originalLeadWeeks} kind={basis.originalLeadWeeks.kind} source={null} suffix="weeks" />
            <div>
              <dt className="text-xs text-muted">Relationship</dt>
              <dd>{basis.dependency.kind === "overlap" ? `Overlap ${weeks(basis.dependency.weeks)}` : basis.dependency.kind === "unknown" ? "Unknown" : "Sequential"}
                <span className="block text-xs text-muted">{basis.dependency.rationale}</span></dd>
            </div>
          </dl>
          <p className="text-xs text-muted">Lead-time trigger: {basis.leadTimeBasis}. Rule {current?.result.ruleVersion ?? "package-week-v1"}.
            Package dependencies only, not a full project critical path. Baseline week is calculated from original inputs, not an approved milestone.</p>
        </div>
      </details>
    </Card>
    <ReleaseReadinessCard package={pkg} />
    <SupplierAssertions revision={current} />
    <Card>
      <CardHeader title="Options evaluated from recorded evidence"
        description="Only supplier statements already accepted into forecast revisions are compared. Unrecorded facts stay unknown." />
      <div className="p-4">
        {alternatives ? <ul className="space-y-3 text-sm">
          {alternatives.assessments.map((option) => <li key={option.id} className="rounded-lg border border-divider p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{option.name}</span>
              {option.id === alternatives.referenceOptionId ? <Badge tone="info">Current statement</Badge> : null}
              {option.viability !== "conditionally_viable" ? <Badge tone="warning">Not a commitment</Badge> : null}
            </div>
            {option.gaps.length ? <p className="mt-1 text-xs text-warning">Not a commitment: missing {option.gaps.map((gap) => gap.field).join(", ")}.</p> : null}
            <ul className="mt-1 list-disc pl-5 text-xs text-muted">
              {option.gaps.map((gap) => <li key={gap.field}>{gap.field}: {gap.reason}</li>)}
              {option.tradeoffs.filter((tradeoff) => tradeoff.difference !== 0).map((tradeoff) => <li key={tradeoff.kind}>
                {tradeoff.kind === "schedule"
                  ? `${weeks(Math.abs(tradeoff.difference))} ${tradeoff.difference > 0 ? "later" : "earlier"} than the current statement`
                  : `Cost difference ${tradeoff.difference} ${tradeoff.unit}`}
              </li>)}
            </ul>
          </li>)}
        </ul> : <p className="text-sm text-muted">Fewer than two complete cited supplier statements are recorded, so no option comparison is shown.</p>}
        <p className="mt-2 text-xs text-muted">Assessment only — nothing is recommended, selected or priced, and no option creates a commitment.</p>
      </div>
    </Card>
    <FollowThrough pkg={pkg} transport={transport} />
    <Card>
      <details className="group">
        <summary className="cursor-pointer list-none border-b border-divider px-4 py-4 text-base font-semibold">
          Audit history <span className="text-sm font-normal text-muted">· {pkg.audit.length} recorded actions</span>
        </summary>
        <div className="p-4"><AuditList audit={pkg.audit} empty="No audit events recorded for this package." /></div>
      </details>
    </Card>
  </section>;
}

const readinessTone = { ready: "success", at_risk: "warning", incomplete: "neutral", blocked: "danger" } as const;
const readinessLabel = { ready: "Ready on recorded facts", at_risk: "At risk", incomplete: "Incomplete",
  blocked: "Blocked" } as const;
const gateTone = { met: "success", in_hand: "info", at_risk: "warning", late: "danger", unknown: "neutral",
  blocked: "danger" } as const;
const gateLabel = { met: "Met", in_hand: "Statement in hand, unverified", at_risk: "At risk", late: "Past need",
  unknown: "Unknown", blocked: "Blocked" } as const;
const gateIcon = { met: CircleCheck, in_hand: FileText, at_risk: AlertTriangle, late: AlertTriangle,
  unknown: ShieldAlert, blocked: Ban } as const;

/**
 * The release-readiness record: five gates read from stored facts only. It never approves a
 * release, and a gate with no record says which fact is missing instead of guessing.
 */
function ReleaseReadinessCard({ package: pkg }: { package: GcPackageView }) {
  const readiness = pkg.readiness;
  if (!readiness) return null;
  return <Card>
    <CardHeader title="Release readiness"
      description="Five gates read from the stored baseline, the accepted revision and the recorded approval. Nothing here releases, awards or sends." />
    <div className="space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={readinessTone[readiness.state]}>{readinessLabel[readiness.state]}</Badge>
        {readiness.latestReleaseWeek !== null
          ? <span className="text-xs text-muted">Latest release week {readiness.latestReleaseWeek}</span> : null}
        {pkg.baseline?.version && pkg.baseline.version > 1
          ? <span className="text-xs text-muted">Baseline version {pkg.baseline.version} of {pkg.baseline.version}
            {pkg.baseline.history?.length ? ` (${pkg.baseline.history.length} kept as history)` : ""}</span> : null}
      </div>
      <dl className="grid gap-3 min-[640px]:grid-cols-2">
        {readiness.gates.map((gate) => <div key={gate.gate} className="min-w-0">
          <dt className="flex flex-wrap items-center gap-2 text-xs text-muted">{gate.label}
            <Badge tone={gateTone[gate.status]}>
              {(() => { const Icon = gateIcon[gate.status]; return <Icon aria-hidden="true" className="mr-1 size-3" />; })()}
              {gateLabel[gate.status]}
            </Badge></dt>
          <dd className="wrap-anywhere">{gate.basis}
            {gate.missing ? <span className="block text-xs text-muted">Missing: {gate.missing}</span> : null}</dd>
        </div>)}
      </dl>
      {pkg.baseline?.history?.length ? <div>
        <h3 className="text-sm font-semibold">Earlier baselines kept as history</h3>
        <ul className="mt-1 list-disc pl-5 text-xs text-muted">
          {pkg.baseline.history.map((entry) => <li key={entry.version}>
            Version {entry.version} · need-by {week(entry.requiredWeek)} · replaced {formatDateTime(entry.supersededAt)}
            {entry.supersededReason ? ` · ${entry.supersededReason}` : ""}
          </li>)}
        </ul>
      </div> : null}
      <p className="text-xs text-muted">Rule {readiness.ruleVersion}. A change to the need-by date appends a new baseline
        version and leaves any approval pinned to the old one stale, so a renewed exact approval is required.</p>
    </div>
  </Card>;
}

function CalculationInput({ label, value, kind, source, suffix }: {
  label: string; value: { value: number; rationale?: string }; kind: "evidence" | "assumption";
  source: SourcePointer | null; suffix: string;
}) {
  return <div>
    <dt className="text-xs text-muted">{label}</dt>
    <dd>{value.value} {suffix} <Badge tone={kind === "evidence" ? "info" : "neutral"}>{kind === "evidence" ? "From source" : "Assumption"}</Badge>
      {value.rationale ? <span className="block text-xs text-muted">{value.rationale}</span> : null}
      {source ? <span className="block text-xs text-muted">{source.location}</span> : null}</dd>
  </div>;
}

function SupplierAssertions({ revision }: { revision: GcRevisionView | null }) {
  if (!revision) return null;
  const facts: [string, ReplyFact<string | number>, string][] = [
    ["Lead time", revision.evidence.leadWeeks, " weeks"],
    ["Lead-time basis", revision.evidence.basis, ""],
    ["Certainty", revision.evidence.certainty, ""],
    ["Exclusions", revision.evidence.exclusions, ""],
  ];
  const assertLabel = (label: string, fact: ReplyFact<string | number>) => {
    if (fact.state !== "found") return fact.state === "conflicting" ? "Conflicting" : fact.state === "missing" ? "Not provided" : "Unreadable";
    if (fact.value === "commitment") return "Supplier claims commitment";
    if (fact.value === "estimate") return "Supplier claims estimate";
    return label === "Lead time" ? "Supplier stated lead" : String(fact.value);
  };
  const location = (source: SourcePointer) => {
    const file = revision.sources.find((item) => item.artifactId === source.artifactId);
    return [file?.filename ?? source.providerSourceId, source.location].filter(Boolean).join(" · ");
  };
  return <Card>
    <CardHeader title="Supplier assertions, unverified"
      description="Typed supplier claims recorded from the reply. They never become a confirmed fact, date or recommendation on their own." />
    <div className="space-y-3 p-4 text-sm">
      <p><Badge tone="warning">Unverified supplier assertion</Badge>
        <span className="ml-2 text-xs text-muted">Reply {revision.reply.id.slice(0, 8)} · received {formatDateTime(revision.reply.receivedAt)} ·{" "}
          <Link className="text-link underline underline-offset-2" href={revision.reply.href}>source</Link></span></p>
      <dl className="grid gap-3 min-[640px]:grid-cols-2">
        {facts.map(([label, fact, suffix]) => <div key={label} className="min-w-0">
          <dt className="text-xs text-muted">{label}</dt>
          <dd className="wrap-anywhere">
            {fact.state === "found" ? <>
              <q className="italic">{String(fact.value)}{label === "Lead time" ? suffix : ""}</q>
              <span className="block text-xs text-muted">{assertLabel(label, fact)} · {location(fact.source)}</span>
            </> : fact.state === "conflicting" ? <>
              <span className="text-warning">Conflicting — unresolved</span>
              <ul>{fact.alternatives.map((item) => <li key={`${item.source.artifactId}:${item.source.location}`}>
                <q>{item.value}</q> · <span className="text-xs text-muted">{location(item.source)}</span>
              </li>)}</ul>
            </> : <>
              <span>{fact.state === "missing" ? "Not provided" : "Unreadable"}</span>
              <span className="block text-xs text-muted">{assertLabel(label, fact)} · {location(fact.source)}</span>
            </>}
          </dd>
        </div>)}
      </dl>
    </div>
  </Card>;
}

function FollowThrough({ pkg, transport }: { pkg: GcPackageView; transport: GcWorkspace["transport"] }) {
  const { decision, followup, current } = pkg;
  const stages: { label: string; done: boolean; detail: string | null }[] = [
    { label: "Proposed", done: !!decision, detail: decision ? `drafted ${formatDateTime(decision.createdAt)} by ${decision.createdByName}` : null },
    { label: "Approved", done: !!decision?.approvedAt,
      detail: decision?.approvedAt ? `${decision.approvedByName ?? "Recorded approver"} · ${formatDateTime(decision.approvedAt)}${decision.status === "stale" ? " · approved, then superseded — a renewed exact approval is required" : ""}` : null },
    { label: "Queued", done: !!followup && followup.status !== "draft" && followup.status !== "approved",
      detail: followup?.status === "draft" ? null : followup?.status === "approved" ? "approved — no send attempt recorded yet"
        : followup ? `${formatDateTime(followup.queuedAt)} by ${followup.queuedByName}` : null },
    { label: transport === "live" ? "Send recorded by Gmail" : "Recorded in Pier, no email sent", done: followup?.status === "provider_accepted",
      detail: followup?.providerMessageId ? (transport === "live" ? `live receipt ${followup.providerMessageId}` : `no email delivered · receipt ${followup.providerMessageId}`) : null },
    { label: "Reply", done: !!followup?.replyHref, detail: followup?.replyHref ? "matched reply recorded" : null },
    { label: "Closed", done: !!followup?.closure,
      detail: followup?.closure ? `${followup.closure.closedByName} · ${formatDateTime(followup.closure.closedAt)}` : null },
  ];
  const lastDone = stages.reduce((last, stage, index) => stage.done ? index : last, -1);
  return <section id={`follow-through-${pkg.id}`} aria-label="Follow-through" className="scroll-mt-24"><Card>
    <CardHeader title="Follow-through"
      description={decision ? "The next question, owner and status chain. Approval is authority to communicate, not to award or approve design." : "No follow-up decision recorded."} />
    <div className="space-y-3 p-4 text-sm">
      {decision ? <dl className="grid gap-3 min-[640px]:grid-cols-2">
        <CardCell label="Next question">{decision.payload.selection}</CardCell>
        <CardCell label="Objective">{decision.payload.objective}</CardCell>
        <CardCell label="Owner">{decision.payload.ownerName}</CardCell>
        <CardCell label="Return-by date and clock">{pkg.followup?.returnBy
          ? `${pkg.followup.returnBy} · ${pkg.clock.text}` : "Not recorded"}</CardCell>
      </dl> : null}
      <div>
        <h3 className="text-sm font-semibold">Status chain</h3>
        <ol className="mt-1 space-y-1 text-xs">
          {stages.map((stage, index) => <li key={stage.label}
            aria-current={index === lastDone ? "step" : undefined}
            className={index === lastDone ? "font-semibold text-fg" : stage.done ? "text-muted" : "text-muted/60"}>
            <span aria-hidden="true" className="inline-block w-4">{stage.done ? "✓" : "○"}</span>
            <span className="sr-only">{stage.done ? "Done: " : "Not yet: "}</span>{stage.label}
            {stage.detail ? <span className="block pl-4 text-muted wrap-anywhere">— {stage.detail}</span> : null}
          </li>)}
        </ol>
        {followup?.state === "closed" ? null : <p className="mt-1 text-xs text-muted">
          {followup ? (followup.status === "draft" ? "Draft — awaiting exact approval."
            : followup.status === "approved" ? "Approved — no send attempt recorded yet."
            : followupStageLabels[followup.state])
            : decision?.status === "approved" ? "Approved — no send attempt recorded yet." : "Not approved — nothing can be sent."}
        </p>}
      </div>
      {followup ? <>
        <dl className="grid gap-3 min-[640px]:grid-cols-2">
          <CardCell label="Attempt">{followup.status === "draft" ? "None yet"
            : followup.status === "approved" ? "Approved — no attempt recorded"
            : `Queued ${formatDateTime(followup.queuedAt)} by ${followup.queuedByName}`}</CardCell>
          <CardCell label="Receipt">
            {followup.status === "provider_accepted" ? (transport === "live" ? "Send recorded by Gmail" : "Recorded in Pier, no email delivered")
              : followup.status === "uncertain" ? "Delivery unknown — not a failure"
              : followup.status === "invalidated" ? "Invalidated before dispatch"
              : followup.status === "draft" || followup.status === "approved" || followup.status === "sending" ? "Not sent yet"
              : followup.status.replaceAll("_", " ")}
            <span className="block text-xs text-muted">{followup.providerMessageId ? `Receipt ${followup.providerMessageId}` : "No provider receipt"}</span>
          </CardCell>
        </dl>
        {followup.outcomeReason ? <p className="text-xs text-warning">{followup.outcomeReason}</p> : null}
        {followup.replyHref ? <p>
          After the reply:{" "}
          {current?.result.changeFromPreviousWeeks != null
            ? `${weeks(Math.abs(current.result.changeFromPreviousWeeks))} ${current.result.changeFromPreviousWeeks > 0 ? "later" : "earlier"} than the previous forecast`
            : "the current forecast stayed unknown"}.{" "}
          <Link className="text-link underline underline-offset-2" href={followup.replyHref}>View the reply that changed it</Link>
          {followup.forecastRevisionId ? " and its accepted forecast revision." : "; its forecast revision is not accepted yet, so the objective stays open."}
        </p> : null}
        {followup.state === "ready_to_close" ? <p className="text-sm">
          Ready to close — evidence: the matched reply and its accepted forecast revision. Only an authorized person can close this item.
        </p> : null}
        {followup.closure ? <div className="rounded-lg bg-success-fill p-3 text-success">
          <p className="font-semibold">{followup.closure.resolution === "resolved" ? "Objective resolved by an operator" : "Objective left unresolved by an operator"}</p>
          <p className="mt-1">{followup.closure.note}</p>
          <p className="mt-1 text-xs">{followup.closure.closedByName} · {formatDateTime(followup.closure.closedAt)}. Closure is not trade or design approval.</p>
        </div> : null}
      </> : null}
      {decision ? <div className="rounded-lg border border-divider p-3">
        <h3 className="text-sm font-semibold">Exact approval</h3>
        <dl className="mt-1 grid gap-2 min-[640px]:grid-cols-2">
          <CardCell label="Recipient">{decision.payload.participant.name} · {decision.payload.participant.email}</CardCell>
          <CardCell label="Attachments">{decision.payload.attachments ? `${decision.payload.attachments} files` : "None"}</CardCell>
          <CardCell label="Transport mode">{transport === "live" ? "Live" : "Local"}</CardCell>
          <CardCell label="Pinned source revision">{pkg.current ? `Reply ${pkg.current.replyId.slice(0, 8)} · ${shortDigest(pkg.current.snapshotSha256)}` : "Not recorded"}</CardCell>
        </dl>
        <p className="mt-2"><span className="text-xs text-muted">Subject</span><br /><span className="font-medium wrap-anywhere">{decision.payload.subject}</span></p>
        <p className="mt-1 whitespace-pre-wrap wrap-anywhere rounded bg-rail p-3 text-xs">{decision.payload.body}</p>
        <p className="mt-2 text-sm">
          {decision.status === "approved" ? <Badge tone="success">Approved</Badge>
            : decision.status === "stale" ? <Badge tone={decision.approvedAt ? "warning" : "danger"}>
              {decision.approvedAt ? "Approved, then superseded" : "Stale — superseded"}</Badge>
            : <Badge tone="warning">Draft — awaiting approval</Badge>}
          <span className="ml-2 text-xs text-muted">
            {decision.approvedAt
              ? `${decision.approvedByName ?? "Recorded approver"} · ${formatDateTime(decision.approvedAt)}. `
              : decision.status === "draft" ? "This is not authority to send. " : ""}
            {decision.status === "stale"
              ? "A later reply changed the pinned evidence, so any further send needs a fresh exact approval. The digest below stays as recorded."
              : "The approved digest for this decision is frozen."}
          </span>
        </p>
        <Digests entries={[{ label: "Decision payload", value: decision.payloadSha256 }]} />
        <p className="mt-1 text-xs text-muted">{transport === "live"
          ? "This recorded approval view does not send. Use the live pilot actions below, where approval and send are separate steps."
          : "Read-only view: the approval was recorded through the existing exact-approval flow. This screen cannot approve or send."}</p>
      </div> : null}
    </div>
  </Card></section>;
}

function ProjectAudit({ audit, projectId }: { audit: GcAuditEntry[]; projectId: string }) {
  return <Card>
    <details>
      <summary className="cursor-pointer list-none border-b border-divider px-4 py-4 text-base font-semibold">
        Audit history <span className="text-sm font-normal text-muted">· {audit.length} recorded actions for this project</span>
      </summary>
      <div className="space-y-3 p-4">
        <a className="btn btn-secondary" download href={`/projects/${projectId}/gc/audit`}>
          <Download aria-hidden="true" className="size-4" /> Export audit CSV
        </a>
        <AuditList audit={audit} empty="No audit events recorded for this project." />
      </div>
    </details>
  </Card>;
}

function AuditList({ audit, empty }: { audit: GcAuditEntry[]; empty: string }) {
  if (!audit.length) return <p className="text-sm text-muted">{empty}</p>;
  const digestOf = (entry: GcAuditEntry) => {
    for (const key of ["payloadSha256", "approvalSha256", "snapshotSha256", "envelopeSha256"]) {
      const value = entry.metadata[key];
      if (typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) return { label: digestLabels[key] ?? key, value };
    }
    return null;
  };
  return <ol className="space-y-2 text-sm">
    {audit.map((entry) => {
      const digest = digestOf(entry);
      return <li key={entry.id} className="border-b border-divider pb-2 last:border-0">
        <p className="flex flex-wrap items-baseline gap-2">
          <span className="font-medium">{auditLabels[entry.eventType] ?? entry.eventType}</span>
          <time className="text-xs text-muted" dateTime={entry.occurredAt.toISOString()}>{formatDateTime(entry.occurredAt)}</time>
          <span className="text-xs text-muted">{entry.actorName}</span>
        </p>
        <p className="text-xs text-muted wrap-anywhere">{entityLabels[entry.entityType] ?? "Recorded action"} · {entry.entityId.slice(0, 8)}</p>
        {digest ? <Digests entries={[digest]} /> : null}
      </li>;
    })}
  </ol>;
}
