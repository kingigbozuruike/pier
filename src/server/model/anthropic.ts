import type { AnthropicMessages, AnthropicMessagesRequest } from "../gc-intake/model-interpretation";
import { AnthropicRejected } from "./provider-error";

const endpoint = "https://api.anthropic.com/v1/messages";
const responseLimit = 64 * 1024;
/** A web search returns its sources inside the response, so a search call carries far more than a plain one. */
const toolResponseLimit = 2 * 1024 * 1024;

async function rejection(response: Response) {
  let providerType = "unknown";
  let providerMessage = "";
  try {
    const text = (await response.text()).slice(0, 4_096);
    const body = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
    if (typeof body.error?.type === "string") providerType = body.error.type.slice(0, 80);
    if (typeof body.error?.message === "string") providerMessage = body.error.message.slice(0, 300);
  } catch {
    // An unreadable error body still leaves the status, which is the rejection.
  }
  const error = new AnthropicRejected(response.status, providerType, providerMessage);
  console.error(`Anthropic request rejected: ${error.status} ${error.providerType}: ${error.providerMessage}`);
  return error;
}

export function anthropicMessages(apiKey: string, send: typeof globalThis.fetch = globalThis.fetch): AnthropicMessages {
  if (!/^[\x21-\x7e]{20,512}$/.test(apiKey)) throw new Error("Anthropic configuration incomplete");
  return {
    kind: "anthropic-messages",
    async messages(request: AnthropicMessagesRequest) {
      const limit = request.tools ? toolResponseLimit : responseLimit;
      const response = await send(endpoint, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: request.model, max_tokens: request.max_tokens, system: request.system, messages: request.messages,
          service_tier: request.service_tier,
          ...(request.inference_geo ? { inference_geo: request.inference_geo } : {}),
          ...(request.tools ? { tools: request.tools } : {}),
        }),
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(request.tools ? 120_000 : 90_000),
      });
      if (!response.ok) throw await rejection(response);
      if (!response.body) throw new Error("Anthropic response unreadable");
      if (Number(response.headers.get("content-length")) > limit) throw new Error("Anthropic response too large");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > limit) throw new Error("Anthropic response too large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    },
  };
}
