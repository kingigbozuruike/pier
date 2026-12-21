import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { AppError } from "@/server/errors";
import { getPool } from "@/server/db/pool";
import { liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { exportWorkspaceRegisterCsv } from "@/server/gc-intake/workspace-export";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";
import { createLiveWorkspaceAdapter } from "@/server/gc-intake/workspace-live";

/**
 * The current register as of this request, as a download. Nothing is sent anywhere.
 *
 * A deployment bound to a pilot mailbox reads the pilot's own rows through the live adapter, so the
 * register a person exports is the one their screen showed — the same weeks, the same evidence.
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
    const csv = exportWorkspaceRegisterCsv(workspace);
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="gc-register-${projectId}.csv"`,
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
