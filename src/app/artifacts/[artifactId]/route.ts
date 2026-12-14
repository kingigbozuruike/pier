import { getArtifact } from "@/server/artifacts/service";
import { getSessionProvider } from "@/server/auth/session";
import { AppError } from "@/server/errors";
import { getObjectStore } from "@/server/storage/object-store";

/** Authorized direct download of a private original. No shared or signed URLs. */
export async function GET(_request: Request, { params }: { params: Promise<{ artifactId: string }> }) {
  const actor = await getSessionProvider().getActor();
  if (!actor) return new Response("Not found", { status: 404 });
  const { artifactId } = await params;
  try {
    const { meta, bytes } = await getArtifact(getObjectStore(), actor, artifactId);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": meta.contentType,
        "Content-Length": String(meta.byteSize),
        // Always a download: uploaded content is never rendered inline in the app origin.
        "Content-Disposition": `attachment; filename="${meta.originalFilename.replace(/"/g, "")}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (error instanceof AppError && error.code === "not_found") {
      return new Response("Not found", { status: 404 });
    }
    throw error;
  }
}
