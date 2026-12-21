import { getSessionProvider } from "@/server/auth/session";
import { getConfig } from "@/server/config";
import { AppError } from "@/server/errors";
import { exportLiveFollowupRegisterCsv } from "@/server/gc-intake/gmail-live-forecast";
import { createLiveContext, liveWorkspaceConfigured, localLiveConfig } from "@/server/gc-intake/live-local";
import { canViewGcWorkspace } from "@/server/gc-intake/workspace-access";

/**
 * Authorized download of one follow-up's evidence: the reviewed reply, the forecast revision it was
 * accepted into, the recorded assessment and any closure. The rows expire with the pilot store; the
 * file does not, so it is the operator's evidence to protect. Nothing is sent anywhere.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ projectId: string; followupId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!canViewGcWorkspace(actor, getConfig().mode) || !liveWorkspaceConfigured()) {
    return new Response("Not found", { status: 404 });
  }
  const binding = localLiveConfig()!;
  if (binding.orgId !== actor.orgId) return new Response("Not found", { status: 404 });
  const { projectId, followupId } = await params;
  try {
    const ctx = await createLiveContext(actor, projectId);
    const { rowCount } = await ctx.db.query(
      `select 1 from gc_gmail_test_followups f join gc_gmail_test_inquiries i on i.id = f.inquiry_id
        where f.id = $1 and (f.org_id,f.binding_id) = ($2,$3) and i.project_id = $4`,
      [followupId, binding.orgId, binding.bindingId, projectId]);
    if (!rowCount) return new Response("Not found", { status: 404 });
    const csv = await exportLiveFollowupRegisterCsv(ctx, followupId);
    return new Response(csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="gc-live-followup-${followupId}.csv"`,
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
