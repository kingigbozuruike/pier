import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AnthropicMessages } from "../../src/server/gc-intake/model-interpretation";
import { prepareGmailInterpretation } from "../../src/server/gc-intake/model-interpretation";
import { fixtureModel } from "../../src/server/live-pilot/offline-model";

/**
 * A model that answers with what the provider really returned, stored by the supervised live check.
 * Each request is matched to the stored answer for the same document, reply, package or message, and a
 * request nothing was recorded for falls back to the hand-written transcripts, so a run says which
 * answers were the provider's. Nothing is validated or corrected here: the answer reaches the production
 * validators exactly as the provider wrote it.
 */
export function recordedModel(recorded: string, fallbackDir: string, replyDir = "docs/demo/summit/replies") {
  const fallback = fixtureModel(fallbackDir);
  const used: string[] = [];
  const raw = async (name: string) => JSON.parse(await readFile(path.join(recorded, `${name}.json`), "utf8")) as unknown;
  const exists = (name: string) => readFile(path.join(recorded, `${name}.json`)).then(() => true, () => false);
  /**
   * A drafted opening repeats the date it was asked to reply by, and Pier asks for a reply a week from the
   * day it prepares the inquiry. The stored draft was written for the day of the live check, so the one
   * thing changed is that date, in its two prose forms; every other word is the provider's.
   */
  const onThisDate = async (answered: unknown, code: string, content: string) => {
    const was = (await raw(`draft/${code}.request`) as { messages: [{ content: string }] }).messages[0].content;
    const prose = (iso: string) => {
      const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
      const name = new Date(Date.UTC(year, month - 1, day)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
      return [`${name} ${day}, ${year}`, `${day} ${name} ${year}`];
    };
    const [from, to] = [(JSON.parse(was) as { askedToReplyBy: string }).askedToReplyBy, (JSON.parse(content) as { askedToReplyBy: string }).askedToReplyBy];
    const text = JSON.stringify(answered);
    const shifted = prose(from).reduce((result, form, index) => result.replaceAll(form, prose(to)[index]!), text);
    return JSON.parse(shifted) as unknown;
  };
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
      if (request.system.includes("Write the opening of a preliminary trade inquiry")) {
        const code = (JSON.parse(content) as { package: { code: string } }).package.code;
        return (await exists(`draft/${code}`)) ? onThisDate(await answer(`draft/${code}`), code, content) : fallback.messages(request);
      }
      if (request.system.includes("You research public facts")) return answer("research/steel-lead-time");
      if (request.system.includes("Interpret the complete numbered")) {
        const followup = request.system.includes("qualitative claims");
        const body = JSON.stringify((JSON.parse(content) as { body: unknown }).body);
        const candidates: { name: string; plain: boolean }[] = [];
        for (const name of await replyNames()) {
          const base = name.replace(/\.followup$/, "");
          const text = (await readFile(path.join(replyDir, `${base}.txt`), "utf8")).replaceAll("\r\n", "\n");
          const prepared = prepareGmailInterpretation("reply", text, name.endsWith(".followup") ? "followup" : undefined);
          if (JSON.stringify((JSON.parse(prepared.request.messages[0].content) as { body: unknown }).body) !== body) continue;
          candidates.push({ name, plain: followup && !name.endsWith(".followup") });
        }
        // The check read this reply in the way it was asked about; a reply the pilot reads as the answer to a
        // question was not asked that way by the check, so its plain answer stands in and is named as such.
        const exact = candidates.find((item) => !item.plain && item.name.endsWith(".followup") === followup);
        const chosen = exact ?? candidates.find((item) => item.plain);
        if (chosen) {
          const answered = await answer(`replies/${chosen.name}`);
          if (!exact) used.push(`${chosen.name} (plain answer for a follow-up read)`);
          return answered;
        }
        console.error("recorded model: no recorded answer for this reply");
        throw new Error("Anthropic request rejected");
      }
      return answer("email/project-email");
    },
  };
  return { provider, used };
}
