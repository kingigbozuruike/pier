import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";
import { AppError } from "@/server/errors";
import { liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { exportWorkspaceAuditCsv } from "@/server/gc-intake/workspace-export";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "@/server/gc-intake/workspace-live";

/**
 * The recorded audit history as a download, from the same read model the workspace renders. The
 * live pilot rows are read through the live adapter when this deployment is bound to them, so an
 * operator can keep the run's evidence without copying a screen.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) return new Response("Not found", { status: 404 });
  const { projectId } = await params;
  try {
    const binding = liveWorkspaceConfigured() ? localLiveConfig() : null;
    const workspace = binding && binding.orgId === actor.orgId
      ? await loadGcWorkspace(actor, projectId, createLiveWorkspaceAdapter({ db: getPool(), binding }))
      : await loadGcWorkspace(actor, projectId);
    return new Response(exportWorkspaceAuditCsv(workspace), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="gc-audit-${projectId}.csv"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") return new Response("Not found", { status: 404 });
    throw error;
  }
}
