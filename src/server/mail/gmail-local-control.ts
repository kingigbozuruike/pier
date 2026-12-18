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

export function gmailCallbackOutcome() {
  let active = false;
  let cancelled = false;
  let settled = false;
  let finish: (connected: boolean) => void = () => undefined;
  const result = new Promise<boolean>((resolve) => { finish = resolve; });
  const settle = (connected: boolean) => {
    settled = true;
    finish(connected);
  };
  return {
    result,
    enter() {
      if (active || cancelled || settled) return false;
      active = true;
      return true;
    },
    complete(connected: boolean, terminal = false) {
      active = false;
      if (connected || cancelled || terminal) settle(connected);
    },
    cancel() {
      cancelled = true;
      if (!active) settle(false);
    },
  };
}

export async function connectLocalGmail(
  begin: () => URL, authorize: (request: Request) => Promise<Response>,
  openBrowser: (url: URL) => Promise<void>, signal: AbortSignal,
) {
  const outcome = gmailCallbackOutcome();
  const cancel = () => outcome.cancel();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const request = gmailLocalCallbackRequest(req.method, req.headers.host, req.url);
    if (!request || signal.aborted) return reply(res, 400, "Gmail callback rejected.");
    if (!outcome.enter()) return reply(res, 409, "Gmail callback not available.");
    let connected = false;
    let terminal = false;
    try {
      const response = await authorize(request);
      connected = response.ok;
      terminal = response.status === 410;
      reply(res, response.ok ? 200 : 400, await response.text());
    } catch {
      reply(res, 400, "Gmail authorization could not be completed.");
    } finally {
      outcome.complete(connected, terminal);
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
    if (!await outcome.result) throw new Error("Gmail authorization did not complete");
  } finally {
    signal.removeEventListener("abort", cancel);
    if (server.listening) await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
  }
}
