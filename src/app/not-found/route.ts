/**
 * Native 404 destination for inaccessible pages. This intentionally
 * bypasses Next's client-only render-error shell: the actual 404 response must
 * contain visible HTML without hydration. No identifiers or request data enter it.
 */
export function GET() {
  return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Not found · Pier</title>
<style>body{margin:0;background:#f8fafc;color:#0f172a;font:16px/1.5 system-ui,sans-serif}header{background:#0f172a;color:white;padding:12px 24px;font-weight:600}main{margin:64px auto;padding:0 24px;text-align:center}h1{font-size:20px}p{font-size:14px;color:#475569}a{display:inline-block;margin-top:24px;padding:8px 12px;border:1px solid #cbd5e1;border-radius:6px;background:white;color:#0f172a;text-decoration:none}a:focus-visible{outline:2px solid #0369a1;outline-offset:3px}</style>
</head><body><header>Pier</header><main><h1>Not found</h1>
<p>This page does not exist, or you do not have access to it.</p>
<a href="/">Back to projects</a></main></body></html>`, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store" },
  });
}

// A native action can encounter denial while rendering its response. Handle a
// method-preserving redirect too, without executing or reflecting submitted data.
export const POST = GET;
