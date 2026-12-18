export function parseProposalJson(text: string): unknown {
  const stack: (Set<string> | null)[] = [];
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "{") stack.push(new Set());
    else if (char === "[") stack.push(null);
    else if (char === "}" || char === "]") stack.pop();
    else if (char === "\"") {
      const start = index++;
      while (index < text.length && text[index] !== "\"") {
        index += text[index] === "\\" ? 2 : 1;
      }
      const keys = stack.at(-1);
      if (!keys) continue;
      let next = index + 1;
      while (next < text.length && /[ \t\r\n]/.test(text[next]!)) next++;
      if (text[next] !== ":") continue;
      const key = JSON.parse(text.slice(start, index + 1)) as string;
      if (keys.has(key)) throw new Error("Duplicate proposal JSON member");
      keys.add(key);
    }
  }
  return JSON.parse(text) as unknown;
}
