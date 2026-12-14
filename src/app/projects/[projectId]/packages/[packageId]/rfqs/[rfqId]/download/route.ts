import { getSessionProvider } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { takeRfqOutput } from "@/server/rfqs/service";

/** Authorized download of one finalised RFQ revision as plain text. Nothing is sent anywhere. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string; packageId: string; rfqId: string }> },
) {
  const actor = await getSessionProvider().getActor();
  if (!actor) return new Response("Not found", { status: 404 });
  const { rfqId } = await params;
  const rev = new URL(request.url).searchParams.get("rev") ?? "";
  if (!/^\d{1,6}$/.test(rev)) return new Response("Not found", { status: 404 });
  try {
    const file = await takeRfqOutput(actor, rfqId, Number(rev), "download");
    return new Response(file.text, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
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
