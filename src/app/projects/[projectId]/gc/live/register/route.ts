import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { getPool } from "@/server/db/pool";
import { AppError } from "@/server/errors";
import { liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { exportWorkspaceRegisterCsv } from "@/server/gc-intake/workspace-export";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "@/server/gc-intake/workspace-live";

/**
 * Authorized download of the live pilot register as of this request, built from the same read model
 * the `/gc/live` screen renders. The rows still expire with the pilot store; the file does not, so it
 * is the operator's evidence and their responsibility to protect. Nothing is sent anywhere.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode) || !liveWorkspaceConfigured()) {
    return new Response("Not found", { status: 404 });
  }
  const binding = localLiveConfig()!;
  if (binding.orgId !== actor.orgId) return new Response("Not found", { status: 404 });
  const { projectId } = await params;
  try {
    const csv = exportWorkspaceRegisterCsv(await loadGcWorkspace(actor, projectId,
      createLiveWorkspaceAdapter({ db: getPool(), binding })));
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="gc-live-register-${projectId}.csv"`,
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
