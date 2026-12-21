"use client";

import { CircleCheck, Download, FileText, Paperclip, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useActionState, useState } from "react";
import { Badge, Callout, Card, CardHeader, EmptyState } from "@/components/ui";
import { INITIAL_ACTION_STATE, type ActionState } from "@/server/action-state";
import type { InquiryPlan, InquiryPlanPackage } from "@/server/gc-intake/inquiry-plan";

const kb = (bytes: number) => `${Math.max(1, Math.ceil(bytes / 1024))} KB`;

const statusLabel = { draft: "Draft waiting for approval", approved: "Approved, not sent", sending: "Send in progress",
  provider_accepted: "Sent", uncertain: "Delivery unknown — do not resend" } as const;

const statusTone = { draft: "info", approved: "warning", sending: "warning", provider_accepted: "success",
  uncertain: "danger" } as const;

function PackageCard({ pkg, ticked, toggle }: {
  pkg: InquiryPlanPackage; ticked: Set<string>; toggle: (value: string) => void;
}) {
  const offered = pkg.contacts.filter((contact) => !contact.existing);
  return <Card>
    <CardHeader title={pkg.label}
      description={<span className="font-mono break-all">{pkg.code}</span>} />
    <div className="space-y-3 p-4 text-sm">
      <dl className="grid gap-2 text-xs sm:grid-cols-2">
        <div><dt className="text-muted">Scope the documents cite</dt>
          <dd className="wrap-anywhere">{pkg.scope ?? "No scope line is cited."}
            {pkg.scopeSource ? <span className="block text-muted">{pkg.scopeSource}</span> : null}</dd></div>
        <div><dt className="text-muted">Required on site</dt><dd>{pkg.needBy ?? "Not stated in the documents"}</dd></div>
        <div><dt className="text-muted">Design maturity</dt>
          <dd className="capitalize">{pkg.readiness ? pkg.readiness.replaceAll("_", " ") : "Not stated in the documents"}</dd></div>
        <div><dt className="text-muted">Depends on</dt><dd>{pkg.dependsOn ?? "No dependency cited"}</dd></div>
        {pkg.informationNeeded.length ? <div className="sm:col-span-2"><dt className="text-muted">Still open from the documents</dt>
          <dd><ul className="list-disc space-y-0.5 pl-4">{pkg.informationNeeded.map((item) =>
            <li key={item} className="wrap-anywhere">{item}</li>)}</ul></dd></div> : null}
      </dl>
      <div>
        <p className="text-xs text-muted">Documents the inquiry carries</p>
        {pkg.attachments.length ? <ul className="mt-1 space-y-1 text-xs">
          {pkg.attachments.map((document) => <li key={document.id} className="flex items-center gap-1.5">
            <Paperclip aria-hidden="true" className="size-3" />
            <span className="wrap-anywhere">{document.filename}</span>
            <span className="text-muted">· {kb(document.byteSize)}</span>
          </li>)}
        </ul> : <p className="text-xs text-muted">None — this inquiry is text only.</p>}
      </div>
      {pkg.blocked ? <Callout tone="warning" title="No inquiry can be prepared for this package">{pkg.blocked}</Callout> : null}
      {offered.length ? <fieldset className="space-y-2">
        <legend className="text-xs text-muted">Approved contacts to invite, preferred first</legend>
        {pkg.contacts.map((contact) => {
          const value = `${pkg.code}:${contact.id}`;
          const disabled = !!contact.existing || !!pkg.blocked;
          return <label key={contact.id} className="flex min-h-11 items-start gap-3 rounded border border-divider p-3">
            <input type="checkbox" name="selection" value={value} className="mt-0.5 size-5 shrink-0 accent-primary"
              disabled={disabled} checked={ticked.has(value)} onChange={() => toggle(value)} />
            <span className="min-w-0">
              <span className="font-medium">{contact.company}</span>
              {contact.recommended ? <Badge tone="success"><ShieldCheck aria-hidden="true" className="mr-1 size-3" />
                Recommended</Badge> : null}
              <span className="block text-xs text-muted">{contact.name} · {contact.trade} · {contact.relationship}</span>
              <span className="block text-xs text-muted wrap-anywhere">{contact.address}</span>
              {contact.existing ? <span className="mt-1 block text-xs">
                <Badge tone={statusTone[contact.existing.status]}>{statusLabel[contact.existing.status]}</Badge>
              </span> : null}
            </span>
          </label>;
        })}
      </fieldset> : null}
    </div>
  </Card>;
}

export function PrepareInquiries({ plan, ledgerMicros, canPrepare, prepareReason, action, workspaceHref, registerHref }: {
  plan: InquiryPlan; ledgerMicros: number | null; canPrepare: boolean; prepareReason: string;
  action: (state: ActionState, form: FormData) => Promise<ActionState>;
  workspaceHref: string; registerHref: string;
}) {
  const [state, submit, pending] = useActionState(action, INITIAL_ACTION_STATE);
  const [ticked, setTicked] = useState(() => new Set(plan.packages.flatMap((pkg) => pkg.blocked ? []
    : pkg.contacts.filter((contact) => contact.recommended && !contact.existing).map((contact) => `${pkg.code}:${contact.id}`))));
  const toggle = (value: string) => setTicked((current) => {
    const next = new Set(current);
    if (next.has(value)) next.delete(value); else next.add(value);
    return next;
  });
  const label = `${ticked.size} ${ticked.size === 1 ? "inquiry" : "inquiries"}`;
  if (!plan.packages.length) {
    return <Card>
      <EmptyState title="No package to take to market yet">
        This project&rsquo;s documents cite no package Pier can ask about. Read them on the project page, or open the
        message the project came from and record it again. <Link href={workspaceHref} className="text-link">Back to the workspace</Link>.
      </EmptyState>
    </Card>;
  }
  return <div className="space-y-4">
    <Callout tone="info" title="What happens when you prepare">
      Pier drafts one preliminary lead-time and budget inquiry per ticked contact, grounded in the scope, need-by date
      and design maturity its documents cite, and pins the exact recipient, subject, body and attached documents by
      digest. Preparing sends nothing: each draft is approved and sent on its own, from the workspace.
      {plan.directory.reason ? <span className="block mt-1">{plan.directory.reason}</span> : null}
      {!canPrepare ? <span className="block mt-1">{prepareReason}</span> : null}
    </Callout>
    <div className="flex flex-wrap items-center gap-2">
      <Link href={registerHref} className="btn btn-secondary"><Download aria-hidden="true" className="size-4" /> Export register CSV</Link>
      <Link href={workspaceHref} className="btn btn-secondary">GC procurement workspace</Link>
    </div>
    {plan.packages.map((pkg) => <PackageCard key={pkg.code} pkg={pkg} ticked={ticked} toggle={toggle} />)}
    <Card>
      <CardHeader title={`Prepare ${label}`}
        description={ledgerMicros === null ? "One metered drafting call per inquiry, priced before the call."
          : `Each draft is one metered call against the project ledger. $${(ledgerMicros / 1_000_000).toFixed(2)} of `
            + "the interpretation budget remains."} />
      <form action={submit} className="space-y-3 p-4">
        {[...ticked].map((value) => <input key={value} type="hidden" name="selection" value={value} />)}
        <label className="flex min-h-11 items-start gap-3 text-sm">
          <input type="checkbox" name="confirmed" value="on" className="mt-0.5 size-5 shrink-0 accent-primary" required />
          I reviewed the packages, the recipients and the documents each inquiry carries.
        </label>
        {state.message ? <Callout role="status" tone={state.ok ? "success" : state.conflict ? "warning" : "danger"}>
          {state.message}{state.ok ? <span className="mt-1 block"><Link href={workspaceHref} className="text-link">
            Approve and send each draft from the workspace.</Link></span> : null}
        </Callout> : null}
        <div className="flex flex-col gap-2 sm:flex-row">
          <button type="submit" className="btn btn-primary" disabled={pending || !canPrepare || !plan.ready || !ticked.size}>
            {pending ? "Drafting…" : `Prepare ${label}`}
          </button>
          {state.ok ? <Link href={workspaceHref} className="btn btn-secondary">
            <CircleCheck aria-hidden="true" className="size-4" /> Review the drafts</Link> : null}
        </div>
        <p className="text-xs text-muted"><FileText aria-hidden="true" className="mr-1 inline size-3" />
          Nothing is sent, scheduled or repeated from this screen. Each draft needs its own exact approval and its own
          send, and a draft whose delivery outcome is unknown is never resent.</p>
      </form>
    </Card>
  </div>;
}
