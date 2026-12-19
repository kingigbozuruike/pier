import Link from "next/link";
import { IntakeAnnouncement, IntakeHeading } from "@/components/gc-intake/focus";
import { InquiryApproval } from "@/components/gc-intake/inquiry-approval";
import { ReplyRegister } from "@/components/gc-intake/reply-register";
import { Badge, Callout, Card, CardHeader, formatDateTime } from "@/components/ui";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { getInquiryReview, type InquiryEnvelope } from "@/server/gc-intake/inquiry";
import { isPackageCode, type ProvisionalFact } from "@/server/gc-intake/proposal";
import { packageLabel } from "@/server/gc-intake/workspace-summary";
import type { IntakeReview } from "@/server/gc-intake/service";
import { getInquiryRegister } from "@/server/gc-intake/trade-replies";
import { nativeNotFound } from "@/server/not-found";
import { approveInquiryAction } from "./actions";

export const metadata = { title: "Synthetic trade inquiry" };

const labels = {
  draft: "Ready for review", blocked: "Not ready for approval", queued: "Queued for simulated dispatch",
  sending: "Simulation attempt in progress", provider_accepted: "Accepted by simulator — no email delivered",
  invalidated: "Approval invalidated — no dispatch", bounced: "Simulator rejected the message",
  failed: "Simulation failed", uncertain: "Simulation outcome unknown",
} as const;

export default async function InquiryPage({ params, searchParams }: {
  params: Promise<{ intakeId: string }>; searchParams: Promise<{ approved?: string }>;
}) {
  if (getConfig().mode !== "local") nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!actor || actor.role !== "admin") nativeNotFound();
  const [{ intakeId }, { approved }] = await Promise.all([params, searchParams]);
  const review = await getInquiryReview(actor, intakeId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    throw error;
  });
  const heading = labels[review.status];
  const register = review.status === "provider_accepted" ? await getInquiryRegister(actor, intakeId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") nativeNotFound();
    throw error;
  }) : null;
  const href = `/gc-intake/${intakeId}/inquiry`;
  const approvedNow = approved === "1" && !!review.approvedAt;
  const contents = review.envelope ? <InquiryContents envelope={review.envelope} source={review.source} /> : null;

  return <article className="mx-auto max-w-3xl space-y-4">
    <Link href={`/gc-intake/${intakeId}`} className="btn btn-secondary">Back to intake evidence</Link>
    <h1 className="text-2xl font-semibold tracking-tight">Trade inquiry</h1>
    <Callout title="Synthetic simulation — no connected mail">This uses a fictional trade address. Nothing is delivered by email.</Callout>
    <Card>
      <div className="space-y-2 p-4">
        <IntakeHeading as="h2" focus={approvedNow} className="text-lg font-semibold">{heading}</IntakeHeading>
        <IntakeAnnouncement message={approvedNow ? `Approval recorded. ${heading}.`
          : register ? "Simulated reply matched. Provisional register updated." : ""} />
        {review.approvedAt ? <p className="wrap-anywhere text-sm text-muted">Approved by {review.approvedBy} · {formatDateTime(review.approvedAt)}</p> : null}
        {review.finishedAt ? <p className="text-sm text-muted">Attempt recorded · {formatDateTime(review.finishedAt)}</p> : null}
        {review.reason ? <p className="text-sm">{review.reason}</p> : null}
        {review.status === "queued" ? <p className="text-sm">The simulator worker owns dispatch. No second approval is needed.</p> : null}
        {review.status === "provider_accepted" ? <>
          <p className="wrap-anywhere text-sm">Simulator receipt: <code className="text-xs">{review.messageId}</code></p>
          {register ? <a href="#reply-register" className="inline-flex min-h-8 items-center text-link underline pointer-coarse:min-h-11">Review matched reply</a>
            : <p className="text-sm">Awaiting simulated reply.</p>}
        </> : null}
        {review.status === "uncertain" ? <p className="text-sm">This is not a confirmed failure. Do not retry.</p> : null}
        {review.status === "draft" && review.sha256 ? <InquiryApproval href={href} sha256={review.sha256}
          action={approveInquiryAction.bind(null, intakeId)}>{contents}</InquiryApproval> : null}
        {review.status === "queued" || review.status === "sending" ? <a href={href} className="btn btn-secondary">Refresh status</a> : null}
      </div>
    </Card>
    {contents ? <Card>
      <CardHeader title={review.approvedAt ? "Approved message and scope" : "Proposed message and scope"} />
      <div className="p-4">{contents}</div>
    </Card> : null}
    {register ? <div id="reply-register"><ReplyRegister register={register} /></div> : null}
  </article>;
}

function InquiryContents({ envelope, source }: { envelope: InquiryEnvelope; source: IntakeReview }) {
  return <div className="space-y-4 text-sm">
    <dl className="grid gap-3">
      {[["Type", "Preliminary availability"], ["From", envelope.sender.address],
        ["Recipient", `${envelope.recipient.name} · ${envelope.recipient.email}`],
        ["Subject", envelope.subject], ["Attachments", "None"]].map(([label, value]) =>
        <div key={label}><dt className="font-semibold">{label}</dt><dd className="wrap-anywhere">{value}</dd></div>)}
    </dl>
    <div><h3 className="font-semibold">Message body</h3>
      <p className="mt-1 whitespace-pre-wrap wrap-anywhere rounded bg-rail p-3">{envelope.bodyText}</p>
    </div>
    <div className="space-y-2">
      <h3 className="font-semibold">Provisional package scope</h3>
      <p className="text-muted">Intake evidence is pinned, not attached. Linking a project did not confirm scope.</p>
      {envelope.scope.map((item) => <div key={item.code} className="rounded-lg border border-divider p-3">
        <p className="font-semibold">{packageLabel(item.code)}</p>
        <dl className="mt-1 space-y-1">
          <Fact name="Scope" fact={item.scope} source={source} />
          <Fact name="Need-by week" fact={item.needByWeek} source={source} />
          <Fact name="Depends on" fact={item.dependsOn} source={source} />
          <Fact name="Drawing specification" fact={item.drawingSpec} source={source} />
        </dl>
      </div>)}
      <p>Source digest: <code className="break-all text-xs">{envelope.source.proposalSha256}</code></p>
    </div>
  </div>;
}

function Fact({ name, fact, source }: { name: string; fact: ProvisionalFact<string | number>; source: IntakeReview }) {
  const location = (ref: { artifactId: string; location: string }) =>
    [source.sources.find((item) => item.artifactId === ref.artifactId)?.filename, ref.location].filter(Boolean).join(" · ");
  return <div>
    <dt className="text-xs text-muted">{name}</dt>
    <dd className="wrap-anywhere">{fact.state === "found" ? <>
      {typeof fact.value === "string" && isPackageCode(fact.value) ? packageLabel(fact.value) : fact.value}
      {typeof fact.value === "number" && fact.certainty === "estimate" ? <> <Badge>Estimate</Badge></> : null}
      <span className="block text-xs text-muted">{location(fact.source)}</span>
    </> : fact.state === "conflicting" ? <>Conflicting — unresolved
      <ul>{fact.alternatives.map((item) => <li key={`${item.source.artifactId}:${item.source.location}`}>{item.value} · {location(item.source)}</li>)}</ul>
    </> : <>
      <span>{fact.state === "missing" ? "Not provided" : "Unreadable"}</span>
      <span className="block text-xs text-muted">{location(fact.source)}</span>
    </>}</dd>
  </div>;
}
