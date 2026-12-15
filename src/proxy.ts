import { NextResponse, type NextRequest } from "next/server";
import {
  SERVER_ACTION_BODY_LIMIT,
  TAKEOFF_ERROR_PARAM,
  TAKEOFF_SIZE_ERROR,
  TAKEOFF_TOO_LARGE,
} from "@/server/artifacts/size";

export function proxy(request: NextRequest) {
  const isActionFetch = request.headers.has("next-action");
  const isMultipart = request.headers.get("content-type")?.startsWith("multipart/form-data");
  if (request.method !== "POST" || !(isActionFetch || isMultipart)) return NextResponse.next();

  // Next clips the Proxy's copy of the body, so it can't validate the true size of a lengthless upload.
  const length = request.headers.get("content-length");
  if (length === null) return new Response("Content-Length is required", { status: 411 });
  if (Number(length) <= SERVER_ACTION_BODY_LIMIT) return NextResponse.next();

  if (isActionFetch) {
    return Response.json({ fieldErrors: { file: TAKEOFF_SIZE_ERROR } }, { status: 413 });
  }

  const packageUrl = request.nextUrl.clone();
  packageUrl.searchParams.set(TAKEOFF_ERROR_PARAM, TAKEOFF_TOO_LARGE);
  return NextResponse.redirect(packageUrl, 303);
}

export const config = {
  matcher: [
    { source: "/projects/:projectId/packages/:packageId", has: [{ type: "header", key: "next-action" }] },
    {
      source: "/projects/:projectId/packages/:packageId",
      has: [{ type: "header", key: "content-type", value: "multipart/form-data(?:;.*)?" }],
    },
  ],
};
