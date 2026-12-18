import { expect, it } from "vitest";
import { parseProposalJson } from "../../src/server/gc-intake/proposal-json";

it.each([
  '{"facts": [], "facts": []}',
  String.raw`{"facts": [], "\u0066acts": []}`,
  '{"facts":[{"field":"lead_weeks","field":"scope"}]}',
  String.raw`{"facts":[{"citations":[{"quote":"forged", "qu\u006fte":"literal"}]}]}`,
  String.raw`{"facts":[{"\ud83d\udee0":0,"🛠":1}]}`,
])("rejects duplicate raw JSON member names in %s", (raw) => {
  expect(() => parseProposalJson(raw)).toThrow("Duplicate proposal JSON member");
});

it("keeps member scopes separate and ignores tokens written inside strings", () => {
  const raw = String.raw`{"facts":[{"field":"same", "quote":"literal: {\"field\":[]} \\\""},
    {"field":"same","quote":"another"}]}`;
  expect(parseProposalJson(raw)).toEqual(JSON.parse(raw));
  expect(() => parseProposalJson('{"facts": [}')).toThrow(SyntaxError);
});
