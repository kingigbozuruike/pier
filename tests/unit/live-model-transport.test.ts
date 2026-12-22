import { afterEach, expect, it, vi } from "vitest";

const budget = vi.hoisted(() => ({
  reserve: vi.fn(async () => "reservation-1"), halt: vi.fn(async () => undefined),
  refused: vi.fn(async () => undefined), release: vi.fn(async () => undefined), usage: vi.fn(async () => undefined),
}));
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: budget.reserve, haltInterpretationBudget: budget.halt,
  releaseRefusedReservation: budget.refused, releaseInterpretationBudget: budget.release,
  recordInterpretationUsage: budget.usage,
}));

import { draftInquiryOpening } from "../../src/server/gc-intake/inquiry-draft";
import { interpretGmailText } from "../../src/server/gc-intake/model-interpretation";
import { researchFindings, researchPublicSources, researchRequest } from "../../src/server/gc-intake/web-research";
import { anthropicMessages } from "../../src/server/model/anthropic";
import { modelParameters } from "../../src/server/model/parameters";
import { AnthropicRejected } from "../../src/server/model/provider-error";
import { readDocumentWithModel, readingMaxOutputTokens, readingModel, readingPricing, legacyReadingPricing,
  readingEnabled } from "../../src/server/project-intake/reading";

const actor = { userId: "u", orgId: "o" } as never;
const key = "sk-ant-api03-this-key-must-never-be-logged-0000";

afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of Object.values(budget)) fn.mockClear();
});

it("sends an inference geography only to the models that accept one", () => {
  expect(modelParameters("claude-haiku-4-5")).toEqual({ service_tier: "standard_only" });
  expect(modelParameters("claude-haiku-4-5-20251001")).toEqual({ service_tier: "standard_only" });
  expect(modelParameters("claude-sonnet-4-6")).toEqual({ service_tier: "standard_only", inference_geo: "global" });
  expect(modelParameters("claude-opus-4-7")).toEqual({ service_tier: "standard_only", inference_geo: "global" });
  expect(modelParameters("claude-sonnet-4-5")).toEqual({ service_tier: "standard_only" });
});

it("puts the geography on the wire only when the request carries one", async () => {
  const bodies: Record<string, unknown>[] = [];
  const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "msg_1" });
  });
  const provider = anthropicMessages(key, send as never);
  const base = { max_tokens: 10, system: "s", messages: [{ role: "user", content: "c" }] as const };
  await provider.messages({ ...base, model: readingModel, ...modelParameters(readingModel) });
  await provider.messages({ ...base, model: "claude-sonnet-4-6", ...modelParameters("claude-sonnet-4-6") });
  expect("inference_geo" in bodies[0]!).toBe(false);
  expect(bodies[1]).toMatchObject({ inference_geo: "global", service_tier: "standard_only" });
});

it("says why the provider refused, in the server log, without the key or the request", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const send = vi.fn(async () => Response.json({ type: "error", error: {
    type: "invalid_request_error", message: "'claude-haiku-4-5-20251001' does not support inference_geo." } }, { status: 400 }));
  const provider = anthropicMessages(key, send as never);
  const failure = await provider.messages({ model: readingModel, max_tokens: 10, system: "SECRET SYSTEM TEXT",
    messages: [{ role: "user", content: "SECRET DOCUMENT" }], service_tier: "standard_only" }).catch((error) => error);
  expect(failure).toBeInstanceOf(AnthropicRejected);
  expect(failure).toMatchObject({ message: "Anthropic request rejected", status: 400, providerType: "invalid_request_error",
    providerMessage: "'claude-haiku-4-5-20251001' does not support inference_geo." });
  const line = String(logged.mock.calls[0]?.[0]);
  expect(line).toBe("Anthropic request rejected: 400 invalid_request_error: 'claude-haiku-4-5-20251001' does not support inference_geo.");
  expect(JSON.stringify(logged.mock.calls)).not.toMatch(/sk-ant|SECRET/);
  const unreadable = anthropicMessages(key, (async () => new Response("<html>bad gateway</html>", { status: 502 })) as never);
  await expect(unreadable.messages({ model: readingModel, max_tokens: 10, system: "s",
    messages: [{ role: "user", content: "c" }], service_tier: "standard_only" })).rejects.toMatchObject({ status: 502, providerType: "unknown" });
});

it("allows a search answer far larger than a plain one", async () => {
  const large = JSON.stringify({ id: "msg_1", padding: "x".repeat(200 * 1024) });
  const send = vi.fn(async () => new Response(large));
  const provider = anthropicMessages(key, send as never);
  const request = { model: "claude-sonnet-4-6", max_tokens: 10, system: "s", messages: [{ role: "user", content: "c" }] as const,
    service_tier: "standard_only" as const };
  await expect(provider.messages(request)).rejects.toThrow("Anthropic response too large");
  await expect(provider.messages({ ...request, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }] }))
    .resolves.toMatchObject({ id: "msg_1" });
});

const refusal = () => new AnthropicRejected(400, "invalid_request_error", "stub");

it("returns the whole reservation of every call the provider refused, and halts nothing", async () => {
  const provider = { kind: "anthropic-messages" as const, messages: async () => { throw refusal(); } };
  const options = { enabled: true, provider };
  await expect(readDocumentWithModel(actor, "schedule.csv", "a,b\n1,2", options)).rejects.toBeInstanceOf(AnthropicRejected);
  // The interpretation wraps any other failure as "no verified proposal"; a refusal must stay a refusal.
  await expect(interpretGmailText(actor, "project", { messageId: "m", text: "Project name: X" }, options, async () => undefined))
    .rejects.toBeInstanceOf(AnthropicRejected);
  await expect(draftInquiryOpening(actor, {
    projectName: "P", jobReference: null, packageLabel: "Steel", packageCode: "steel", scope: "steel frame", scopeSource: null,
    needBy: null, readiness: null, dependsOn: null, informationNeeded: [],
    counterpart: { company: "C", contactName: "N", trade: "T" }, documentNames: [], returnBy: "2027-01-01",
  }, options)).rejects.toBeInstanceOf(AnthropicRejected);
  await expect(researchPublicSources(actor, { project: { name: "P", jobReference: null }, packages: [], risk: [],
    questions: ["What is the lead time for steel?"] }, { provider }, async () => undefined)).rejects.toBeInstanceOf(AnthropicRejected);
  expect(budget.reserve).toHaveBeenCalledTimes(4);
  expect(budget.refused).toHaveBeenCalledTimes(4);
  expect(budget.refused).toHaveBeenCalledWith(actor, "reservation-1");
  expect(budget.halt).not.toHaveBeenCalled();
});

const grounding = {
  projectName: "P", jobReference: null, packageLabel: "Steel", packageCode: "steel", scope: "steel frame", scopeSource: null,
  needBy: null, readiness: null, dependsOn: null, informationNeeded: [],
  counterpart: { company: "C", contactName: "N", trade: "T" }, documentNames: [], returnBy: "2027-01-01",
};
const everyPath = (options: { enabled: true; provider: { kind: "anthropic-messages"; messages: () => Promise<never> } }) => [
  () => readDocumentWithModel(actor, "schedule.csv", "a,b\n1,2", options),
  () => interpretGmailText(actor, "project", { messageId: "m", text: "Project name: X" }, options, async () => undefined),
  () => draftInquiryOpening(actor, grounding, options),
  () => researchPublicSources(actor, { project: { name: "P", jobReference: null }, packages: [], risk: [],
    questions: ["What is the lead time for steel?"] }, options, async () => undefined),
];

it("keeps the reservation held, and stops nothing, when a call drops with no answer at all", async () => {
  for (const reason of ["socket hang up", "The operation was aborted due to timeout"]) {
    const provider = { kind: "anthropic-messages" as const, messages: async () => { throw new Error(reason); } };
    for (const call of everyPath({ enabled: true, provider })) await expect(call()).rejects.toThrow();
  }
  expect(budget.reserve).toHaveBeenCalledTimes(8);
  // Usage is unknown, so nothing is returned to the ledger: the worst case stays counted as spent.
  expect(budget.refused).not.toHaveBeenCalled();
  expect(budget.release).not.toHaveBeenCalled();
  // And the next call is not refused for it.
  expect(budget.halt).not.toHaveBeenCalled();
});

it("names a dropped call plainly and does not let the diagnostic leave the server", async () => {
  const provider = { kind: "anthropic-messages" as const, messages: async () => { throw new Error("socket hang up"); } };
  await expect(readDocumentWithModel(actor, "schedule.csv", "a,b\n1,2", { enabled: true, provider }))
    .rejects.toThrow("Reading call failed: usage unknown");
  await expect(interpretGmailText(actor, "project", { messageId: "m", text: "Project name: X" },
    { enabled: true, provider }, async () => undefined)).rejects.toThrow("Interpretation call failed: usage unknown");
});

it("returns a refused call's reservation only for a 4xx; a 5xx may have been billed and stays held", async () => {
  const fail = (status: number) => ({ kind: "anthropic-messages" as const,
    messages: async (): Promise<never> => { throw new AnthropicRejected(status, "error", "stub"); } });
  for (const call of everyPath({ enabled: true, provider: fail(529) })) await expect(call()).rejects.toBeInstanceOf(AnthropicRejected);
  expect(budget.reserve).toHaveBeenCalledTimes(4);
  expect(budget.refused).not.toHaveBeenCalled();
  expect(budget.halt).not.toHaveBeenCalled();
  for (const call of everyPath({ enabled: true, provider: fail(400) })) await expect(call()).rejects.toBeInstanceOf(AnthropicRejected);
  expect(budget.refused).toHaveBeenCalledTimes(4);
  expect(budget.halt).not.toHaveBeenCalled();
});

it("still halts the ledger for an answer whose usage contradicts its reservation", async () => {
  const answer = { id: "msg_1", model: readingModel, stop_reason: "end_turn", content: [{ type: "text", text: "{}" }],
    usage: { input_tokens: 5_000_000, output_tokens: 10 } };
  const provider = { kind: "anthropic-messages" as const, messages: async () => answer };
  await expect(readDocumentWithModel(actor, "schedule.csv", "a,b\n1,2", { enabled: true, provider }))
    .rejects.toThrow("Reading budget halted: usage mismatch");
  expect(budget.halt).toHaveBeenCalledTimes(1);
  expect(budget.refused).not.toHaveBeenCalled();
});

it("sends the reader the parameters Haiku accepts and room for a whole narrative", async () => {
  const messages = vi.fn(async (...request: unknown[]) => { void request; throw refusal(); });
  await readDocumentWithModel(actor, "narrative.pdf", "line one", { enabled: true, provider: { kind: "anthropic-messages", messages } })
    .catch(() => undefined);
  const request = messages.mock.calls[0]![0] as Record<string, unknown>;
  expect(request).toMatchObject({ model: "claude-haiku-4-5", max_tokens: readingMaxOutputTokens, service_tier: "standard_only" });
  expect("inference_geo" in request).toBe(false);
  expect(readingMaxOutputTokens).toBeGreaterThanOrEqual(6_000);
});

it("accepts the confirmed pricing line as it was and as it now reads, and only those", () => {
  const env = (line: string) => ({ PIER_DOCUMENT_MODEL_ENABLE: "1", ANTHROPIC_API_KEY: "k", PIER_DOCUMENT_PRICING_CONFIRMED: line });
  expect(readingEnabled(env(readingPricing)).enabled).toBe(true);
  expect(readingEnabled(env(legacyReadingPricing)).enabled).toBe(true);
  expect(readingEnabled(env(`${readingPricing} extra`)).enabled).toBe(false);
  expect(readingPricing).not.toContain("inference_geo");
  expect(legacyReadingPricing).toContain("inference_geo=global");
});

it("reads a search answer the way the provider shapes one: many cited text blocks, results and an error result", () => {
  const url = "https://www.aisc.org/lead-times";
  const notes = JSON.stringify({ notes: [{ packageCode: "steel", question: "What are typical lead times for W-shapes?",
    finding: "Mill rolling lead times for wide-flange shapes were quoted in months.", state: "unverified",
    citations: [{ url, title: "Lead times", quote: "wide-flange shapes were quoted in months", publishedOrUpdated: null }] }], gaps: [] });
  const cited = Array.from({ length: 30 }, (_, index) => ({ type: "text", text: `Sentence ${index}. `,
    citations: [{ type: "web_search_result_location", url, title: "Lead times", cited_text: "wide-flange shapes were quoted in months", encrypted_index: "x" }] }));
  const raw = { id: "msg_search", model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [
    { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "steel lead times" } },
    { type: "web_search_tool_result", tool_use_id: "srv_1", content: [{ type: "web_search_result", url, title: "Lead times", encrypted_content: "e" }] },
    { type: "server_tool_use", id: "srv_2", name: "web_search", input: { query: "second" } },
    { type: "web_search_tool_result", tool_use_id: "srv_2", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
    ...cited, { type: "text", text: notes },
  ], usage: { input_tokens: 9000, output_tokens: 700, server_tool_use: { web_search_requests: 2 } } };
  const found = researchFindings(raw, []);
  expect(found.notes).toHaveLength(1);
  expect(found.notes[0]).toMatchObject({ packageCode: "steel", state: "unverified", citations: [{ url }] });
  const request = researchRequest({ project: { name: "P", jobReference: null }, packages: [], risk: [], questions: ["What are typical lead times?"] }, []);
  expect(request).toMatchObject({ model: "claude-sonnet-4-6", tools: [{ type: "web_search_20250305" }], inference_geo: "global" });
  expect(request.max_tokens).toBeGreaterThanOrEqual(4_000);
});
