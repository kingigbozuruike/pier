import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PrepareInquiries } from "@/components/gc-intake/prepare-inquiries";
import { PageHeader } from "@/components/ui";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";
import { AppError } from "@/server/errors";
import { remainingInterpretationMicros } from "@/server/gc-intake/interpretation-budget";
import { inquiryDraftReservationMicros } from "@/server/gc-intake/inquiry-draft";
import { loadInquiryPlan } from "@/server/gc-intake/inquiry-plan";
import { createLiveContext, livePagePolicy, liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { nativeNotFound } from "@/server/not-found";
import { prepareInquiries } from "./actions";

export const metadata = { title: "Prepare trade inquiries" };

export default async function PrepareInquiriesPage({ params }: { params: Promise<{ projectId: string }> }) {
  if (!liveWorkspaceConfigured()) nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) nativeNotFound();
  const binding = localLiveConfig()!;
  if (binding.orgId !== actor.orgId) nativeNotFound();
  const { projectId } = await params;
  const policy = await livePagePolicy();
  const ledgerMicros = policy.interpret
    ? await (async () => { const client = await getPool().connect();
      try { return await remainingInterpretationMicros(client); } finally { client.release(); } })().catch(() => null)
    : null;
  const ctx = await createLiveContext(actor, projectId).catch(() => null);
  if (!ctx) notFound();
  // Only "this project is not yours" becomes a 404; a transient read failure surfaces as itself
  // instead of sending the operator to a not-found page mid-run.
  const plan = await loadInquiryPlan(ctx, projectId, { modelReady: policy.interpret, modelReason: policy.modelReason })
    .catch((error: unknown) => {
      if (error instanceof AppError && error.code === "not_found") notFound();
      throw error;
    });
  return <div className="space-y-5">
    <PageHeader
      eyebrow={<Link href={`/projects/${projectId}/gc/live`}
        className="mb-2 inline-flex items-center gap-1.5 rounded-sm font-medium text-link hover:underline">
        <ArrowLeft aria-hidden="true" className="size-3.5" /> GC procurement workspace
      </Link>}
      title="Prepare trade inquiries"
      description={<>{plan.project.name}{plan.project.jobReference
        ? <> · Job <span className="font-mono break-all">{plan.project.jobReference}</span></> : null}</>} />
    <PrepareInquiries plan={plan} ledgerMicros={ledgerMicros} reservationMicros={inquiryDraftReservationMicros}
      canPrepare={policy.interpret}
      prepareReason={policy.modelReason} action={prepareInquiries.bind(null, projectId)}
      workspaceHref={`/projects/${projectId}/gc/live`} registerHref={`/projects/${projectId}/gc/live/register`} />
  </div>;
}
