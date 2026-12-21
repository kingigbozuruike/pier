import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AnthropicMessages } from "../gc-intake/model-interpretation";

/**
 * The model answers a browser run and the tests replay, kept as transcripts beside the mailbox
 * fixtures.
 *
 * They are written the way a model answers: the labelled project lines are quoted whole, the prose
 * scope is paraphrased, each document reading quotes the line it came from, and one transcript keeps
 * a paraphrase that cannot be anchored so the refusal path has a real example. The provider below
 * only decides which transcript answers a prompt; it validates nothing and corrects nothing, so a
 * transcript that a real model could not have produced still fails exactly as it would live.
 */
export interface FixtureModelOptions {
  /** Which project interpretation transcript answers; the default is the one a careful model writes. */
  project?: "project" | "project-prose-scope";
}

const cache = new Map<string, unknown>();
const transcript = async (dir: string, name: string) => {
  const file = path.join(dir, name);
  if (!cache.has(file)) cache.set(file, JSON.parse(await readFile(file, "utf8")));
  return cache.get(file);
};

const tokens = (bytes: number) => Math.max(1, Math.ceil(bytes / 4));

function envelope(model: string, text: string, inputBound: number, maxTokens: number) {
  return {
    id: `msg_offline_${Math.abs(hash(text)).toString(36).slice(0, 20)}`,
    model,
    stop_reason: "end_turn",
    content: [{ type: "text", text }],
    usage: { input_tokens: Math.min(tokens(inputBound / 2), Math.max(1, inputBound)),
      output_tokens: Math.min(tokens(Buffer.byteLength(text)), maxTokens) },
  };
}

function hash(value: string) {
  let result = 0;
  for (const char of value) result = (result * 31 + char.charCodeAt(0)) | 0;
  return result;
}

/** The document a reading prompt is about, from the filename the prompt carries. */
function documentName(content: string) {
  try {
    const parsed = JSON.parse(content) as { document?: { filename?: unknown } };
    return typeof parsed.document?.filename === "string" ? parsed.document.filename : "";
  } catch {
    return "";
  }
}

function packageCode(content: string) {
  try {
    const parsed = JSON.parse(content) as { package?: { code?: unknown } };
    return typeof parsed.package?.code === "string" ? parsed.package.code : "";
  } catch {
    return "";
  }
}

export function fixtureModel(dir: string, options: FixtureModelOptions = {}): AnthropicMessages {
  return {
    kind: "anthropic-messages",
    async messages(request) {
      const content = request.messages[0].content;
      const inputBound = Buffer.byteLength(request.system) + Buffer.byteLength(content) + 256;
      const answer = async (name: string) => JSON.stringify(await transcript(dir, name));
      if (request.system.includes("Classify one numbered project document")) {
        const file = documentName(content).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
        // The schedule arrives twice, as the GC's CSV and as the architect's PDF, and the two cite the
        // same packages in different words: the transcript is named for the file it answers, extension
        // included, and falls back to the bare name when a document has only one form.
        for (const candidate of [`document-${file}.json`,
          `document-${file.replace(/-(pdf|csv|md|txt|xlsx|docx)$/, "")}.json`]) {
          try {
            return envelope(request.model, await answer(candidate), inputBound, request.max_tokens);
          } catch {
            continue;
          }
        }
        console.error("offline model: no transcript for", file);
        throw new Error("Anthropic request rejected");
      }
      if (request.system.includes("Write the opening of a preliminary trade inquiry")) {
        return envelope(request.model, await answer(`inquiry-${packageCode(content)}.json`), inputBound,
          request.max_tokens);
      }
      if (request.system.includes("You research public facts")) {
        // A research answer is a search result block plus the cited notes; the URLs the model cites
        // have to be sources the provider returned, exactly as they do live.
        const fixture = (await transcript(dir, "research.json")) as {
          results: { url: string; title: string }[]; notes: unknown[]; gaps: string[] };
        return {
          id: `msg_offline_${Math.abs(hash(content)).toString(36).slice(0, 20)}`,
          model: request.model,
          stop_reason: "end_turn",
          content: [
            { type: "web_search_tool_result", content: fixture.results },
            { type: "text", text: JSON.stringify({ notes: fixture.notes, gaps: fixture.gaps }) },
          ],
          usage: { input_tokens: Math.min(tokens(inputBound / 2), inputBound), output_tokens: 400,
            server_tool_use: { web_search_requests: 1 } },
        };
      }
      if (request.system.includes("Interpret the complete numbered")) {
        const replies = (await transcript(dir, "replies.json")) as { match: string; facts: unknown }[];
        const matched = replies.find((reply) => content.includes(reply.match));
        if (!matched) throw new Error("Anthropic request rejected");
        return envelope(request.model, JSON.stringify({ facts: matched.facts }), inputBound, request.max_tokens);
      }
      return envelope(request.model, await answer(`${options.project ?? "project"}.json`), inputBound,
        request.max_tokens);
    },
  };
}
