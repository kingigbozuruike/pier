import { z } from "zod";
import type { Actor } from "../actor";
import { modelParameters } from "../model/parameters";
import { isProviderRejection, isUnbilledRejection } from "../model/provider-error";
import {
  haltInterpretationBudget, recordInterpretationUsage, releaseInterpretationBudget, releaseRefusedReservation,
  reserveInterpretationBudget,
} from "./interpretation-budget";
import type { AnthropicMessages } from "./model-interpretation";

/**
 * One metered drafting call behind the inquiry screen: the model writes the opening paragraphs of a
 * preliminary lead-time and budget inquiry from the package the project's own documents cite. It is
 * given only cited facts, it may not add a number that is not among them, and the questions and
 * return-by date are appended by deterministic code, so the reviewable message is grounded even
 * when the prose is generated.
 */
const model = "claude-sonnet-4-6";
const maxOutputTokens = 600;
const minOpeningChars = 160;
const maxOpeningChars = 1_700;
const printable = /^[\x20-\x7e\n]+$/;

/**
 * The most one draft can reserve on the ledger, so the screen can say what preparing N inquiries costs
 * before anyone presses it: the largest prompt Pier will send, at the input rate, plus the whole output
 * allowance and the same headroom the reservation carries.
 */
const maxPromptBytes = 6_000;
export const inquiryDraftReservationMicros = Math.ceil((maxPromptBytes + 1_000) * 3) + maxOutputTokens * 15 + 1_000;
export const draftPricing = "claude-sonnet-4-6 input=3 output=15 USD/MTok inference_geo=global service_tier=standard_only";

export interface InquiryGrounding {
  projectName: string;
  jobReference: string | null;
  packageLabel: string;
  packageCode: string;
  /** The scope line the documents cite for this package. */
  scope: string;
  /** Where that line came from, for the review. */
  scopeSource: string | null;
  /** The date or project week the documents require the package on site. */
  needBy: string | null;
  /** How far the design has developed, in the reader's own words. */
  readiness: string | null;
  dependsOn: string | null;
  /** What the documents still leave open; the inquiry is allowed to ask about these. */
  informationNeeded: string[];
  counterpart: { company: string; contactName: string; trade: string };
  documentNames: string[];
  returnBy: string;
}

const system = `Write the opening of a preliminary trade inquiry for a general contractor's preconstruction lead to one approved subcontractor or supplier. Return only {"opening":"..."}. Use two short paragraphs of plain ASCII text, no more than 1000 characters in all, no greeting line, no sign-off, no lists, no headings, no placeholders, no URLs, no phone numbers, no prices, no dates and no quantities beyond the facts supplied. Ground every statement in the facts: quote the package scope the documents give, name the project, say where the design currently stands, and ask for a preliminary lead time and an indicative budget appropriate to that design maturity. Never state or imply a final quantity, a commitment, a schedule you are not given, or that the design is approved. The message is not an RFQ, an invitation to bid or an authorization to proceed. Do not mention tests, simulations or drafts.`;

const usageEnvelope = z.object({
  id: z.string().regex(/^msg_[A-Za-z0-9_-]{1,128}$/),
  model: z.string().regex(/^claude-sonnet-4-6(?:-[0-9a-z-]{1,40})?$/),
  usage: z.object({
    input_tokens: z.int().min(0).max(1_000_000),
    output_tokens: z.int().min(0).max(maxOutputTokens),
    cache_creation_input_tokens: z.int().min(0).max(1_000_000).nullish(),
    cache_read_input_tokens: z.int().min(0).max(1_000_000).nullish(),
  }),
});
const envelope = z.object({
  stop_reason: z.literal("end_turn"),
  content: z.tuple([z.object({ type: z.literal("text"), text: z.string().max(8_192) })]),
});

export interface InquiryDraftUsage {
  responseId: string; model: string; inputTokens: number; outputTokens: number;
  cacheCreationInputTokens: number; cacheReadInputTokens: number; actualMicros: number; reservedMicros: number;
}

export function inquiryDraftPrompt(grounding: InquiryGrounding) {
  return JSON.stringify({
    project: { name: grounding.projectName, jobReference: grounding.jobReference },
    package: { code: grounding.packageCode, label: grounding.packageLabel, scope: grounding.scope,
      scopeSource: grounding.scopeSource, requiredOnSite: grounding.needBy, designReadiness: grounding.readiness,
      dependsOn: grounding.dependsOn },
    stillOpenInTheDocuments: grounding.informationNeeded.slice(0, 8),
    documentsNamedInTheInquiry: grounding.documentNames.slice(0, 8),
    counterpart: grounding.counterpart,
    askedToReplyBy: grounding.returnBy,
  });
}

/**
 * A model writes typographic punctuation however it is asked not to. Quotes, dashes, the ellipsis and
 * non-breaking spaces have a plain ASCII form that means the same thing, so they are converted rather
 * than refusing an otherwise grounded opening; any other character still refuses it.
 */
export function asciiPunctuation(text: string) {
  return text.replace(/[\u2018\u2019\u201a\u2032]/g, "'").replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/[\u2010-\u2012\u2212]/g, "-").replace(/[\u2013\u2014]/g, " - ").replace(/\u2026/g, "...")
    .replace(/[\u00a0\u2009\u202f]/g, " ");
}

/** The request one inquiry draft sends, for a supervised check that has no ledger. */
export function inquiryDraftRequest(grounding: InquiryGrounding) {
  return { model, max_tokens: maxOutputTokens, system, messages: [{ role: "user" as const, content: inquiryDraftPrompt(grounding) }] as const,
    ...modelParameters(model) };
}

/** Every number the draft may use is one the supplied facts already carry. */
function numbers(text: string) {
  return [...text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])/g)].map((match) => match[1]!);
}

/**
 * A draft is accepted whole or refused whole: invented numbers, invented scope, non-ASCII text, or
 * a length outside the reviewable bound means the opening cannot be trusted to be grounded.
 */
export function validateInquiryOpening(raw: unknown, grounding: InquiryGrounding): string {
  const text = envelope.parse(raw).content[0].text.trim();
  const json = /^```(?:json)?\n([\s\S]*)\n```$/.exec(text)?.[1] ?? text;
  let parsed: unknown;
  try {
    const start = json.indexOf("{");
    const end = json.lastIndexOf("}");
    parsed = JSON.parse(start < 0 || end <= start ? json : json.slice(start, end + 1));
  } catch {
    throw new Error("Inquiry draft was not valid JSON");
  }
  const { opening } = z.strictObject({ opening: z.string() }).parse(parsed);
  const clean = asciiPunctuation(opening).replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (clean.length < minOpeningChars || clean.length > maxOpeningChars) throw new Error("Inquiry draft was outside the reviewable length");
  if (!printable.test(clean)) throw new Error("Inquiry draft carried characters that cannot be sent");
  if (/https?:\/\/|www\./i.test(clean)) throw new Error("Inquiry draft carried a link");
  const supported = new Set(numbers(JSON.stringify(grounding)));
  const invented = numbers(clean).filter((value) => !supported.has(value));
  if (invented.length) throw new Error("Inquiry draft stated a figure the documents do not");
  const scopeWords = grounding.scope.toLowerCase().split(/\s+/).filter((word) => word.length > 4);
  if (scopeWords.length && !scopeWords.some((word) => clean.toLowerCase().includes(word))) {
    throw new Error("Inquiry draft does not quote the cited package scope");
  }
  return clean;
}

function actualMicros(raw: unknown, inputBound: number) {
  const { id, model: served, usage } = usageEnvelope.parse(raw);
  if (usage.input_tokens > inputBound || usage.cache_creation_input_tokens || usage.cache_read_input_tokens) {
    throw new Error("Draft usage mismatch");
  }
  const micros = Math.ceil(usage.input_tokens * 3 + usage.output_tokens * 15);
  return { responseId: id, model: served, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0, cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
    actualMicros: micros };
}

function requireProvider(options?: { enabled?: boolean; provider?: AnthropicMessages }) {
  const provider = options?.provider;
  if (options?.enabled !== true || provider?.kind !== "anthropic-messages" || typeof provider.messages !== "function") {
    throw new Error("Inquiry drafting is switched off");
  }
  return provider;
}

/** Draft one inquiry opening behind the metered ledger, reserving before the call and settling after. */
export async function draftInquiryOpening(actor: Actor, grounding: InquiryGrounding,
  options?: { enabled?: boolean; provider?: AnthropicMessages }): Promise<{ opening: string; usage: InquiryDraftUsage }> {
  const provider = requireProvider(options);
  const content = inquiryDraftPrompt(grounding);
  const inputBound = Buffer.byteLength(system) + Buffer.byteLength(content) + 256;
  const worstCaseMicros = Math.ceil(inputBound * 3) + maxOutputTokens * 15 + 1_000;
  if (!Number.isSafeInteger(worstCaseMicros) || worstCaseMicros > 6_000_000) throw new Error("The inquiry is too large to price");
  const reservationId = await reserveInterpretationBudget(actor, worstCaseMicros);
  let raw: unknown;
  try {
    raw = await provider.messages({
      model, max_tokens: maxOutputTokens, system, messages: [{ role: "user", content }],
      ...modelParameters(model),
    });
  } catch (error) {
    if (isProviderRejection(error)) {
      if (isUnbilledRejection(error)) await releaseRefusedReservation(actor, reservationId);
      throw error;
    }
    throw new Error("Inquiry drafting call failed: usage unknown");
  }
  let usage: ReturnType<typeof actualMicros>;
  try {
    usage = actualMicros(raw, inputBound);
    await recordInterpretationUsage(actor, { ...usage, reservedMicros: worstCaseMicros });
    if (usage.actualMicros > worstCaseMicros) throw new Error("Draft usage mismatch");
  } catch {
    await haltInterpretationBudget(actor);
    throw new Error("Inquiry drafting budget halted: usage mismatch");
  }
  await releaseInterpretationBudget(actor, reservationId, usage.actualMicros).catch(() => undefined);
  return { opening: validateInquiryOpening(raw, grounding), usage: { ...usage, reservedMicros: worstCaseMicros } };
}

const readinessLabels: Record<string, string> = {
  not_started: "not started", schematic: "schematic design", design_development: "design development",
  ready_for_pricing: "ready for pricing",
};

export const readinessLabel = (value: string | null) => value ? readinessLabels[value] ?? value.replaceAll("_", " ") : null;

/**
 * The exact body: the drafted opening, the cited facts it rests on, the questions the counterpart is
 * asked to answer in one line each, and the return-by date. The list is code, not the model, so every
 * inquiry asks the questions the reply reader can actually read back.
 */
export function composeInquiryBody(opening: string, grounding: InquiryGrounding) {
  const readiness = readinessLabel(grounding.readiness);
  const open = grounding.informationNeeded.slice(0, 3);
  return [
    opening,
    "",
    `What we have on ${grounding.packageLabel}:`,
    `Scope per the documents: ${grounding.scope}`,
    ...(grounding.needBy ? [`Required on site: ${grounding.needBy}`] : []),
    ...(readiness ? [`Design maturity: ${readiness}`] : []),
    ...(grounding.dependsOn ? [`The package depends on ${grounding.dependsOn} being released first`] : []),
    ...(open.length ? [`Still open from the design team: ${open.join("; ")}`] : []),
    ...(grounding.documentNames.length
      ? [`Attached for reference: ${grounding.documentNames.join(", ")}`] : []),
    "",
    `Please reply in this thread by ${grounding.returnBy}, or say if you cannot, with one line for each item:`,
    "Lead weeks: <number>",
    "Lead basis: <what starts the lead time>",
    "Certainty: estimate or commitment",
    "Exclusions: <text>",
    "Price (optional, indicative only): <amount> <currency> <per what>",
    "",
    "This is a preliminary lead-time and budget inquiry, not an RFQ, order or authorization to proceed.",
  ].join("\r\n");
}
