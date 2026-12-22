/**
 * A response the provider sent back with an error status. The call produced no completion, so it was
 * not billed: callers release their reservation instead of halting the ledger, and a person's attempt is
 * not spent. The type and message are the provider's own account of the refusal and carry no request
 * content or key; they exist so the server log can say why.
 */
export class AnthropicRejected extends Error {
  constructor(readonly status: number, readonly providerType: string, readonly providerMessage: string) {
    super("Anthropic request rejected");
    this.name = "AnthropicRejected";
  }
}

/**
 * A rejection the provider will not bill: a request it refused (4xx). A server error (5xx), a timeout or a
 * dropped connection may have been billed in part, so none of those is unbilled and their reservation stays
 * held as spent. The plain-message form is the offline stand-in's refusal.
 */
export const isUnbilledRejection = (error: unknown) =>
  error instanceof AnthropicRejected ? error.status >= 400 && error.status < 500
    : error instanceof Error && error.message === "Anthropic request rejected";

export const isProviderRejection = (error: unknown) =>
  error instanceof AnthropicRejected || (error instanceof Error && error.message === "Anthropic request rejected");

export function describeRejection(error: unknown) {
  return error instanceof AnthropicRejected
    ? `${error.status} ${error.providerType}: ${error.providerMessage}` : "rejected";
}
