import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";
import { AppError } from "@/server/errors";
import { exportWorkspaceRegisterCsv } from "@/server/gc-intake/workspace-export";
import { loadGcWorkspace } from "@/server/gc-intake/workspace-read-model";

/** Authorized download of the current register as of this request. Nothing is sent anywhere. */
export async function GET(_request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode)) return new Response("Not found", { status: 404 });
  const { projectId } = await params;
  try {
    const csv = exportWorkspaceRegisterCsv(await loadGcWorkspace(actor, projectId));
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
