import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { inboxCopy } from "../../src/components/gc-intake/live-intake-copy";
import { interpretGmailText } from "../../src/server/gc-intake/model-interpretation";
import { inboxFailure } from "../../src/server/gc-intake/operator-failure";

vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async () => "reservation", haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined, releaseInterpretationBudget: async () => undefined,
}));

const actor = { userId: "u", orgId: "o" } as never;
const email = readFileSync("docs/demo/summit/project-email.txt", "utf8");
const text = email.slice(email.indexOf("\n\n") + 2).replaceAll("\r\n", "\n");
const lines = text.split("\n");
const lineOf = (start: string) => lines.findIndex((line) => line.startsWith(start)) + 1;
const projectName = lineOf("Project name:");
const jobReference = lineOf("Job reference:");
const scope = lineOf("It is a nine-storey");

const answer = (facts: unknown) => ({
  id: "msg_1", model: "claude-sonnet-4-6", stop_reason: "end_turn",
  usage: { input_tokens: 1319, output_tokens: 207 },
  content: [{ type: "text", text: JSON.stringify({ facts }) }],
});
const read = (facts: unknown, body = text) => interpretGmailText(actor, "project", { messageId: "m1", text: body },
  { enabled: true, provider: { kind: "anthropic-messages", messages: async () => answer(facts) } }, async () => undefined);
const identity = [
  { field: "project_name", citations: [{ line: projectName, quote: lines[projectName - 1] }] },
  { field: "job_reference", citations: [{ line: jobReference, quote: lines[jobReference - 1] }] },
];

afterEach(() => vi.restoreAllMocks());

it("reads the Summit email's identity even when the model's scope cannot be anchored", async () => {
  // The model paraphrases the scope, as it does for prose: the identity it did anchor must still stand.
  const paraphrased = { field: "scope", citations: [{ line: scope, quote: lines[scope - 1],
    value: "Nine-storey office building over two levels of parking" }] };
  const proposal = await read([...identity, paraphrased]);
  expect(proposal.facts.map(({ field, state }) => [field, state])).toEqual([
    ["project_name", "provisional"], ["job_reference", "provisional"],
  ]);
  expect(proposal.facts[1]!.evidence[0]).toMatchObject({ value: "SUM-104", basis: "labelled_line" });
});

it("drops a scope cited across two hard-wrapped lines and keeps one quoted from a single line", async () => {
  const both = { field: "scope", citations: [
    { line: scope, quote: lines[scope - 1], value: "nine-storey office building" },
    { line: scope + 1, quote: lines[scope], value: "nine-storey office building" }] };
  expect((await read([...identity, both])).facts.map(({ field }) => field)).toEqual(["project_name", "job_reference"]);
  const single = { field: "scope", citations: [{ line: scope, quote: "nine-storey office building", value: "nine-storey office building" }] };
  expect((await read([...identity, single])).facts.map(({ field, state }) => [field, state])).toEqual([
    ["project_name", "provisional"], ["job_reference", "provisional"], ["scope", "unresolved"],
  ]);
});

it("still refuses what must be strict: a labelled field, an unsupported field and a malformed answer", async () => {
  const wrongLine = { field: "job_reference", citations: [{ line: projectName, quote: lines[projectName - 1] }] };
  await expect(read([wrongLine])).rejects.toMatchObject({ diagnostic: "output_validation: Unsupported citation" });
  const twoNames = text.replace("Job reference:", "Project name: Summit Annex\nJob reference:");
  await expect(read(identity, twoNames)).rejects.toMatchObject({ diagnostic: "output_validation: Incomplete evidence for proposed field" });
  await expect(read([{ field: "send_mail", citations: [{ line: 1, quote: "x" }] }])).rejects.toMatchObject({
    diagnostic: expect.stringContaining("output_validation") });
});

it("tells the operator what to do and logs only the stage and rule when nothing verified", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failure = await read([{ field: "send_mail", citations: [{ line: 1, quote: "x" }] }]).catch((error) => error);
  const state = inboxFailure(failure);
  expect(state.message).toBe("Pier couldn't confirm its reading against the message text, so nothing was recorded. "
    + "That attempt used part of the pilot ledger. Try again; if it keeps happening, check that the message "
    + "states the project name and job reference.");
  expect(state.message).toBe(inboxCopy.failureUnverified);
  expect(state.message).not.toMatch(/offline|fictional|simulated|synthetic|zod/i);
  expect(logged).toHaveBeenCalledWith("Live intake not verified:", expect.stringMatching(/^output_validation: /));
  expect(JSON.stringify(logged.mock.calls)).not.toContain("Summit");
});
