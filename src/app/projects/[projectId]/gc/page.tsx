import { notFound } from "next/navigation";
import { GcWorkspaceView } from "@/components/gc-intake/gc-workspace";
import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { liveWorkspaceConfigured } from "@/server/gc-intake/live-local";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { needsAttention } from "@/server/gc-intake/workspace-summary";
import { nativeNotFound } from "@/server/not-found";
import { listResearchNotes, researchEnabled } from "@/server/gc-intake/web-research";
import { getPool } from "@/server/db/pool";
import { runResearch, reviewResearch } from "./research-actions";
import { remainingInterpretationMicros } from "@/server/gc-intake/interpretation-budget";
import { getProjectDocumentation, requireProjectDocumentOperator } from "@/server/project-intake/service";

export const metadata = { title: "GC procurement workspace" };

export default async function GcWorkspacePage({ params, searchParams }: {
  params: Promise<{ projectId: string }>; searchParams: Promise<{ filter?: string }>;
}) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) nativeNotFound();
  const [{ projectId }, query] = await Promise.all([params, searchParams]);
  const workspace = await loadGcWorkspace(actor, projectId).catch((error: unknown) => {
    if (error instanceof AppError && error.code === "not_found") notFound();
    throw error;
  });
  const attentionOnly = query.filter === "attention";
  const filtered = attentionOnly
    ? { ...workspace, packages: workspace.packages.filter((pkg) => needsAttention({
      status: pkg.status, decision: pkg.decision?.status ?? null, followup: pkg.followup?.state ?? null })) }
    : workspace;
  const liveHref = liveWorkspaceConfigured() ? `/projects/${projectId}/gc/live` : undefined;
  // Reading the documents is what proposes packages; when the register is still empty the page says
  // so and points at the cited list instead of asking for a demo.
  const proposedFromDocuments = workspace.packages.length ? null : await (async () => {
    try {
      requireProjectDocumentOperator(actor!);
      const view = await getProjectDocumentation(actor!, projectId);
      return view.register.packages.length
        ? { count: view.register.packages.length, intakeHref: `/projects/${projectId}/intake` } : null;
    } catch { return null; }
  })();
  const gate = researchEnabled();
  const ledgerMicros = async () => {
    const client = await getPool().connect();
    try { return await remainingInterpretationMicros(client); } catch { return null; } finally { client.release(); }
  };
  const notes = gate.enabled ? await listResearchNotes(getPool(), actor!.orgId, projectId).catch(() => []) : [];
  return <GcWorkspaceView workspace={{ ...filtered, proposedFromDocuments }} attentionOnly={attentionOnly} liveHref={liveHref}
    research={{ notes, enabled: gate.enabled, reason: gate.reason, canAct: gate.enabled, projectId,
      costMicros: await ledgerMicros(),
      run: runResearch.bind(null, projectId, "canonical"), review: reviewResearch.bind(null, projectId, "canonical") }} />;
}
