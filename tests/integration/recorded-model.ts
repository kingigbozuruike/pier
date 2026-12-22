import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AnthropicMessages } from "../../src/server/gc-intake/model-interpretation";
import { prepareGmailInterpretation } from "../../src/server/gc-intake/model-interpretation";

/**
 * A model that answers with what the provider really returned, stored by the supervised live check.
 * Each request is matched to the stored answer for the same document, the same reply read the same way
 * (plain or as a follow-up) or the same message; a request nothing was recorded for is
 * refused, as the provider would refuse nothing it was never asked. Nothing is validated or corrected
 * here: the answer reaches the production validators exactly as the provider wrote it.
 */
export function recordedModel(recorded: string, replyDir = "docs/demo/summit/replies") {
  const used: string[] = [];
  const raw = async (name: string) => JSON.parse(await readFile(path.join(recorded, `${name}.json`), "utf8")) as unknown;
  const replyNames = async () => (await import("node:fs/promises")).readdir(path.join(recorded, "replies"))
    .then((names) => names.filter((name) => name.endsWith(".json")).map((name) => name.replace(/\.json$/, "")));
  const provider: AnthropicMessages = {
    kind: "anthropic-messages",
    async messages(request) {
      const content = request.messages[0].content;
      const answer = async (name: string) => { used.push(name); return raw(name); };
      if (request.system.includes("Read one numbered project document")) {
        const filename = (JSON.parse(content) as { document: { filename: string } }).document.filename;
        return answer(`reader/${filename}`);
      }
      if (request.system.includes("You research public facts")) return answer("research/steel-lead-time");
      if (request.system.includes("Interpret the complete numbered")) {
        const followup = request.system.includes("qualitative claims");
        const body = JSON.stringify((JSON.parse(content) as { body: unknown }).body);
        for (const name of await replyNames()) {
          if (name.endsWith(".followup") !== followup) continue;
          const text = (await readFile(path.join(replyDir, `${name.replace(/\.followup$/, "")}.txt`), "utf8")).replaceAll("\r\n", "\n");
          const prepared = prepareGmailInterpretation("reply", text, followup ? "followup" : undefined);
          if (JSON.stringify((JSON.parse(prepared.request.messages[0].content) as { body: unknown }).body) === body) {
            return answer(`replies/${name}`);
          }
        }
        console.error("recorded model: no recorded answer for this reply");
        throw new Error("Anthropic request rejected");
      }
      return answer("email/project-email");
    },
  };
  return { provider, used };
}
