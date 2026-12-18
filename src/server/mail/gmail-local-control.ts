import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gmailRedirectUri } from "./gmail-readonly";

const callback = new URL(gmailRedirectUri);
const callbackHost = callback.host;

export function gmailLocalCallbackRequest(method: string | undefined, host: string | undefined, target: string | undefined) {
  if (method !== "GET" || host !== callbackHost || !target || target.length > 8192 ||
      !target.startsWith(`${callback.pathname}?`) || /[\r\n\0#]/.test(target)) return null;
  return new Request(`${callback.origin}${target}`);
}

function reply(res: ServerResponse, status: number, text: string) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Type": "text/plain; charset=utf-8",
  });
  res.end(text);
}

export async function connectLocalGmail(
  begin: () => URL, authorize: (request: Request) => Promise<Response>,
  openBrowser: (url: URL) => Promise<void>, signal: AbortSignal,
) {
  let finish: (ok: boolean) => void = () => undefined;
  const outcome = new Promise<boolean>((resolve) => { finish = resolve; });
  const cancel = () => finish(false);
  let handling = false;
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const request = gmailLocalCallbackRequest(req.method, req.headers.host, req.url);
    if (!request || signal.aborted) return reply(res, 400, "Gmail callback rejected.");
    if (handling) return reply(res, 409, "Gmail callback already in progress.");
    handling = true;
    try {
      const response = await authorize(request);
      reply(res, response.ok ? 200 : 400, await response.text());
      if (response.ok) finish(true);
    } catch {
      reply(res, 400, "Gmail authorization could not be completed.");
    } finally {
      handling = false;
    }
  };
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 16384 },
    (req, res) => { void handle(req, res); });
  server.maxConnections = 4;
  try {
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) throw new Error("Gmail authorization cancelled");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(3210, "127.0.0.1", resolve);
    }).catch(() => { throw new Error("Local Gmail callback port unavailable"); });
    if (signal.aborted) throw new Error("Gmail authorization cancelled");
    await openBrowser(begin());
    if (!await outcome) throw new Error("Gmail authorization cancelled or expired");
  } finally {
    signal.removeEventListener("abort", cancel);
    if (server.listening) await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
  }
}
