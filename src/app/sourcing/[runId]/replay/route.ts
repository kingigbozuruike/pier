import { requireActor } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getRunWorkspace } from "@/server/sourcing/workspace";
import { renderDecisionTrace } from "@/server/sourcing/trace";

export async function GET(_request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const { runId } = await params;
    const { run, touchpoints, inputs, activeExceptions, resolvedExceptions, reviews } = await getRunWorkspace(await requireActor(), runId);
    const history = resolvedExceptions.length ? "\nResolved exception history:\n" + resolvedExceptions.map((e) => `  [resolved] ${e.message} ${e.resolution}`).join("\n") + "\n" : "";
    return Response.json({ synthetic: true, timingMethod: "Client-measured visible, focused time, idle cutoff 30 seconds; missing JS is unknown, not zero. Not a savings claim.", runId, trace: renderDecisionTrace({ ...run, exceptions: activeExceptions }) + history, resolvedExceptions, recommendations: run.recommendations, recommendationInputs: inputs, contractorReviews: reviews, touchpoints }, {
      headers: { "Content-Disposition": `attachment; filename="sourcing-${runId}-replay.json"`, "Cache-Control": "private, no-store" },
    });
  } catch (error) { if (error instanceof AppError && error.code === "not_found") return new Response("Not found", { status: 404 }); throw error; }
}
