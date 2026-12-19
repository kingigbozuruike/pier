import type { AnthropicMessages, AnthropicMessagesRequest } from "../gc-intake/model-interpretation";

const endpoint = "https://api.anthropic.com/v1/messages";
const responseLimit = 64 * 1024;

export function anthropicMessages(apiKey: string, send: typeof globalThis.fetch = globalThis.fetch): AnthropicMessages {
  if (!/^[\x21-\x7e]{20,512}$/.test(apiKey)) throw new Error("Anthropic configuration incomplete");
  return {
    kind: "anthropic-messages",
    async messages(request: AnthropicMessagesRequest) {
      const response = await send(endpoint, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: request.model, max_tokens: request.max_tokens, system: request.system, messages: request.messages,
          service_tier: request.service_tier, inference_geo: request.inference_geo,
          ...(request.tools ? { tools: request.tools } : {}),
        }),
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("Anthropic request rejected");
      }
      if (!response.body) throw new Error("Anthropic response unreadable");
      if (Number(response.headers.get("content-length")) > responseLimit) throw new Error("Anthropic response too large");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > responseLimit) throw new Error("Anthropic response too large");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    },
  };
}
