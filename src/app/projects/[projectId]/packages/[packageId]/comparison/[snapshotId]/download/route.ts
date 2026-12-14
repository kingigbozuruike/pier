import { getSessionProvider } from "@/server/auth/session";
import { downloadReviewedSnapshot } from "@/server/comparison/service";
import { AppError } from "@/server/errors";

/** Authorized download of one reviewed comparison, from its pinned values. Internal only; nothing is sent anywhere. */
export async function GET(_request: Request, { params }: { params: Promise<{ projectId: string; packageId: string; snapshotId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!actor) return new Response("Not found", { status: 404 });
  const { projectId, packageId, snapshotId } = await params;
  try {
    const file = await downloadReviewedSnapshot(actor, snapshotId, { projectId, packageId });
    return new Response(file.text, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${file.filename}"`,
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
