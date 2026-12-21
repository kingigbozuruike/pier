import { notFound } from "next/navigation";
import { GcWorkspaceView } from "@/components/gc-intake/gc-workspace";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";
import { AppError } from "@/server/errors";
import { remainingInterpretationMicros } from "@/server/gc-intake/interpretation-budget";
import { projectMemberOptions } from "@/server/gc-intake/live-internal-requests";
import { livePagePolicy, liveProjectRuleNote, liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "@/server/gc-intake/workspace-live";
import { nativeNotFound } from "@/server/not-found";
import { listProjects } from "@/server/projects/service";
import { listResearchNotes, researchEnabled } from "@/server/gc-intake/web-research";
import { runResearch, reviewResearch } from "../research-actions";
import { approveLiveDraft, checkLiveMailbox, decideLiveIntake, inspectInboxMessage, inspectInboxReply, inspectLiveReply,
  recordInboxIntake, recordInboxReply, submitLiveDraft, submitLiveStep } from "./actions";

export const metadata = { title: "Live GC workspace" };

export default async function LiveGcWorkspacePage({ params }: { params: Promise<{ projectId: string }> }) {
  if (!liveWorkspaceConfigured()) nativeNotFound();
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) nativeNotFound();
  const binding = localLiveConfig()!;
  if (binding.orgId !== actor.orgId) nativeNotFound();
  const { projectId } = await params;
  const workspace = await loadGcWorkspace(actor, projectId,
    createLiveWorkspaceAdapter({ db: getPool(), binding })).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  const policy = await livePagePolicy();
  const ruleNote = await liveProjectRuleNote().catch(() => null);
  const ledgerMicros = policy.interpret && policy.read
    ? await (async () => { const client = await getPool().connect();
      try { return await remainingInterpretationMicros(client); } finally { client.release(); } })().catch(() => null)
    : null;
  // Public-source research keeps its own gate; on this page it reads the live pilot packages.
  const researchGate = researchEnabled();
  const researchNotes = researchGate.enabled
    ? await listResearchNotes(getPool(), actor.orgId, projectId).catch(() => []) : [];
  return <GcWorkspaceView workspace={workspace} attentionOnly={false}
    liveHref={`/projects/${projectId}/gc`} registerHref={`/projects/${projectId}/gc/live/register`}
    prepareHref={`/projects/${projectId}/gc/live/inquiries`}
    liveActions={{ inboxRuleNote: ruleNote, approve: approveLiveDraft.bind(null, projectId),
      send: submitLiveDraft.bind(null, projectId),
      step: submitLiveStep.bind(null, projectId), inspect: inspectLiveReply.bind(null, projectId),
      inbox: { check: checkLiveMailbox.bind(null, projectId), inspect: inspectInboxMessage.bind(null, projectId),
        record: recordInboxIntake.bind(null, projectId), inspectReply: inspectInboxReply.bind(null, projectId),
        recordReply: recordInboxReply.bind(null, projectId) },
      intake: { decide: decideLiveIntake.bind(null, projectId) }, policy,
      linkableProjects: (await listProjects(actor)).map((project) => ({ id: project.id, name: project.name,
        jobReference: project.jobReference ?? null })),
      members: await projectMemberOptions(getPool(), actor, projectId).catch(() => []),
      readEnabled: policy.read, model: { enabled: policy.interpret, reason: policy.modelReason, ledgerMicros } }}
    research={{ notes: researchNotes, enabled: researchGate.enabled, reason: researchGate.reason,
      canAct: researchGate.enabled, projectId, costMicros: ledgerMicros,
      run: runResearch.bind(null, projectId, "live"), review: reviewResearch.bind(null, projectId, "live") }} />;
}
