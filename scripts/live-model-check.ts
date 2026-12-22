import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { inquiryDraftRequest, validateInquiryOpening, composeInquiryBody, type InquiryGrounding }
  from "../src/server/gc-intake/inquiry-draft";
import { prepareGmailInterpretation, type AnthropicMessages, type AnthropicMessagesRequest }
  from "../src/server/gc-intake/model-interpretation";
import { researchFindings, researchRequest, type ResearchContext } from "../src/server/gc-intake/web-research";
import { anthropicMessages } from "../src/server/model/anthropic";
import { AnthropicRejected } from "../src/server/model/provider-error";
import { readDocumentText } from "../src/server/project-intake/documents";
import { describeOpenItem, readingOrder, readingRequest, ReadingRefused, validateReading, type DocumentReading }
  from "../src/server/project-intake/reading";
import { mergeReadings, type ProjectDocumentation } from "../src/server/project-intake/register";
import { loadLocalEnv } from "./env";

/**
 * A supervised check of every live model path against the Summit documents, using the production
 * prompt, the production request parameters and the production validator for each.
 *
 * It sends real requests, so it runs only when `--live` is given. It opens no database, reads no
 * mailbox and sends no mail: the ledger, the pilot store and Gmail are never touched, and everything it
 * learns is printed and written under the output directory so a run can be handed back as raw answers.
 * The model key is read from ANTHROPIC_API_KEY and is never printed or written.
 *
 *   npm run live-model:check -- --live [--only reader,email,replies,research,draft] [--out DIR]
 */
const usage = "usage: npm run live-model:check -- --live [--only reader,email,replies,research,draft] [--out DIR]";
const summit = path.resolve("docs/demo/summit");
const allPaths = ["reader", "email", "replies", "research", "draft"] as const;
type PathName = (typeof allPaths)[number];

interface Outcome {
  path: PathName;
  name: string;
  result: "accepted" | "refused" | "rejected" | "failed";
  reasons: string[];
  keys: string[];
  usage?: { input: number; output: number; stop: string | null; model: string | null };
}
const outcomes: Outcome[] = [];
const expectations: { name: string; ok: boolean; detail: string }[] = [];

function args() {
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  if (!argv.includes("--live")) {
    console.error(`This check sends real requests to the model provider, so it needs --live.\n${usage}`);
    process.exit(2);
  }
  const only = (value("--only")?.split(",").map((item) => item.trim()).filter(Boolean) ?? [...allPaths]) as PathName[];
  const unknown = only.filter((item) => !allPaths.includes(item));
  if (unknown.length) {
    console.error(`Unknown path: ${unknown.join(", ")}\n${usage}`);
    process.exit(2);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return { only, out: path.resolve(value("--out") ?? path.join(homedir(), ".capy", "work", "live-model-check", stamp)) };
}

function save(out: string, name: string, data: unknown) {
  const file = path.join(out, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`);
}

const clip = (value: string, length = 110) => (value.length > length ? `${value.slice(0, length - 1)}…` : value);
const usageOf = (raw: unknown) => {
  const body = raw as { usage?: { input_tokens?: number; output_tokens?: number }; stop_reason?: string; model?: string };
  return { input: body?.usage?.input_tokens ?? 0, output: body?.usage?.output_tokens ?? 0,
    stop: body?.stop_reason ?? null, model: body?.model ?? null };
};

async function send(provider: AnthropicMessages, out: string, pathName: PathName, name: string,
  request: AnthropicMessagesRequest): Promise<unknown | null> {
  save(out, `${pathName}/${name}.request.json`, request);
  try {
    const raw = await provider.messages(request);
    save(out, `${pathName}/${name}.json`, raw);
    return raw;
  } catch (error) {
    const rejected = error instanceof AnthropicRejected;
    const reason = rejected ? `${error.status} ${error.providerType}: ${error.providerMessage}`
      : error instanceof Error ? error.message : "unknown error";
    save(out, `${pathName}/${name}.error.txt`, `${reason}\n`);
    outcomes.push({ path: pathName, name, result: rejected ? "rejected" : "failed", reasons: [reason], keys: [] });
    console.log(`  ${pathName}/${name}: ${rejected ? "REJECTED BY PROVIDER" : "FAILED"} - ${reason}`);
    return null;
  }
}

function record(outcome: Outcome) {
  outcomes.push(outcome);
  console.log(`  ${outcome.path}/${outcome.name}: ${outcome.result.toUpperCase()}`
    + (outcome.usage ? ` (${outcome.usage.input} in / ${outcome.usage.output} out, ${outcome.usage.stop})` : ""));
  for (const key of outcome.keys) console.log(`      ${key}`);
  for (const reason of outcome.reasons) console.log(`      ! ${reason}`);
}

function want(name: string, actual: unknown, wanted: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  expectations.push({ name, ok, detail: ok ? String(wanted) : `got ${JSON.stringify(actual)}, wanted ${JSON.stringify(wanted)}` });
}

const textOf = (value: { text: string | null; quote?: string } | null | undefined) => value?.text ?? value?.quote ?? null;
const evidenceValue = (item: unknown) => (item && typeof item === "object" && "value" in item ? (item as { value: unknown }).value : null);

async function reader(provider: AnthropicMessages, out: string) {
  console.log("\nDocument reader (claude-haiku-4-5)");
  // The order the message lists them; the reader then puts the documents that list packages first.
  const listed = ["milestone-schedule.pdf", "milestone-schedule.csv", "architect-schematic-design.pdf", "owner-program.pdf"];
  const ordered = [...listed].sort((left, right) => readingOrder(left) - readingOrder(right));
  const known: string[] = [];
  const documents: { id: string; filename: string; reading: DocumentReading }[] = [];
  for (const filename of ordered) {
    const text = await readDocumentText(readFileSync(path.join(summit, filename)));
    if (text.state !== "text_read") {
      record({ path: "reader", name: filename, result: "failed", reasons: [text.reason], keys: [] });
      continue;
    }
    const { lines, request } = readingRequest(filename, text.text, known);
    const raw = await send(provider, out, "reader", filename, request);
    if (raw === null) continue;
    try {
      const reading = validateReading(raw, lines, { knownCodes: known });
      for (const pkg of reading.packages) if (!known.includes(pkg.code)) known.push(pkg.code);
      documents.push({ id: filename, filename, reading });
      record({ path: "reader", name: filename, result: "accepted", usage: usageOf(raw),
        keys: [
          `${reading.documentType}; project ${textOf(reading.project.name) ?? "-"}; job ${textOf(reading.project.jobReference) ?? "-"}`
            + `; location ${textOf(reading.project.location) ?? "-"}; owner ${textOf(reading.project.owner) ?? "-"}; architect ${textOf(reading.project.architect) ?? "-"}`
            + `; start ${reading.project.startDate?.date ?? "-"}`,
          ...reading.packages.map((pkg) => `${pkg.code}: need ${pkg.needBy?.week ?? pkg.needBy?.date ?? "-"}, release ${pkg.releaseStart?.week ?? pkg.releaseStart?.date ?? "-"}`
            + `, depends ${pkg.dependsOn?.code ?? "-"}, readiness ${pkg.readiness?.state ?? "-"}, scope ${clip(textOf(pkg.scope) ?? "-", 60)}`),
          ...(reading.openItems ?? []).map((item) => `open: ${describeOpenItem(item)} -> ${item.affects.join(",") || "-"}`),
        ],
        reasons: (reading.dropped ?? []).map((item) => `dropped ${clip(item, 160)}`) });
    } catch (error) {
      if (!(error instanceof ReadingRefused) && !(error instanceof Error)) throw error;
      record({ path: "reader", name: filename, result: "refused", usage: usageOf(raw), keys: [], reasons: [clip(error.message, 300)] });
    }
  }
  if (!documents.length) return null;
  const merged = mergeReadings(documents);
  checkRegister(merged);
  return merged;
}

const weeks: Record<string, { need: number; release: number }> = {
  steel: { need: 48, release: 16 }, roofing: { need: 52, release: 30 }, cooling: { need: 54, release: 24 },
  switchgear: { need: 56, release: 26 }, glazing: { need: 58, release: 30 },
};

function checkRegister(register: ProjectDocumentation) {
  console.log("\nThe project Pier would build from those readings");
  const supported = <T>(value: { state: string; value?: T }) => (value.state === "supported" ? (value as { value: T }).value : null);
  want("register: the five packages under one set of codes", register.packages.map((pkg) => pkg.code).sort(), Object.keys(weeks).sort());
  for (const pkg of register.packages) {
    const expected = weeks[pkg.code];
    if (!expected) continue;
    want(`register: ${pkg.code} required-on-site week`, supported(pkg.needBy)?.week ?? null, expected.need);
    want(`register: ${pkg.code} release week`, supported(pkg.releaseStart)?.week ?? null, expected.release);
  }
  const roofing = register.packages.find((pkg) => pkg.code === "roofing");
  want("register: roofing depends on steel", roofing ? supported(roofing.dependsOn) : null, "steel");
  want("register: start date", supported(register.startDate), "2027-01-04");
  want("register: project name", textOf(supported(register.projectFields.name)), "Summit Office Development");
  want("register: location", textOf(supported(register.projectFields.location)), "1180 Kestrel Parkway, Summit Ridge, Colorado");
  want("register: owner", textOf(supported(register.projectFields.owner)), "Summit Ridge Development LLC");
  want("register: architect", textOf(supported(register.projectFields.architect)), "Halstead & Pike Architects");
  want("register: no document control number as the job reference", register.projectFields.jobReference.state === "missing", true);
  const owed = register.openItems.filter((item) => item.owner && item.week);
  want("register: all nine open design items the documents list, each with an owner and a week", [owed.length, register.openItems.length], [9, 9]);
  const st02 = owed.find((item) => item.reference === "ST-02");
  want("register: ST-02 owed by the structural engineer in week 12", [st02?.owner?.toLowerCase(), st02?.week], ["structural engineer", 12]);
  for (const pkg of register.packages) {
    console.log(`  ${pkg.code}: need ${supported(pkg.needBy)?.week ?? "-"}, release ${supported(pkg.releaseStart)?.week ?? "-"}, depends ${supported(pkg.dependsOn) ?? "-"}, scope ${clip(textOf(supported(pkg.scope)) ?? "-", 70)}`);
  }
  for (const item of register.openItems) console.log(`  open: ${describeOpenItem(item)} (${item.affects.join(",") || "-"})`);
}

async function email(provider: AnthropicMessages, out: string) {
  console.log("\nProject email body (claude-sonnet-4-6)");
  const file = readFileSync(path.join(summit, "project-email.txt"), "utf8").replaceAll("\r\n", "\n");
  const body = file.slice(file.indexOf("\n\n") + 2);
  const prepared = prepareGmailInterpretation("project", body);
  const raw = await send(provider, out, "email", "project-email", prepared.request);
  if (raw === null) return;
  try {
    const { facts, dropped } = prepared.check(raw);
    record({ path: "email", name: "project-email", result: "accepted", usage: usageOf(raw), reasons: dropped.map((item) => `dropped ${clip(item, 160)}`),
      keys: facts.map((fact) => `${fact.field}: ${fact.state} ${JSON.stringify(fact.evidence.map(evidenceValue))}`) });
    const value = (field: string) => evidenceValue(facts.find((fact) => fact.field === field)?.evidence[0]);
    want("email: project name", value("project_name"), "Summit Office Development");
    want("email: job reference", value("job_reference"), "SUM-104");
    want("email: identity is source-backed", facts.some((fact) => (fact.field === "project_name" || fact.field === "job_reference") && fact.state === "provisional"), true);
  } catch (error) {
    record({ path: "email", name: "project-email", result: "refused", usage: usageOf(raw), keys: [],
      reasons: [`${error instanceof Error ? error.message : "refused"}${(error as { diagnostic?: string }).diagnostic ? ` (${(error as { diagnostic?: string }).diagnostic})` : ""}`] });
  }
}

type Wanted = { lead?: number | null; certainty?: string | null; price?: string | null; currency?: string | null; basis?: string | null;
  leadBasis?: string; conditional?: boolean };
const replyWanted: Record<string, Wanted> = {
  "glazing-decline": { lead: null, price: null, certainty: null },
  "mechanical-design-readiness": { lead: 30, certainty: "estimate", price: null, leadBasis: "approved equipment submittals" },
  "roofing-initial": { lead: 22, certainty: "estimate", price: "14", currency: "USD", basis: "per square foot" },
  "steel-a-initial": { lead: 34, certainty: "estimate", price: "1240", currency: "USD", basis: "per ton", leadBasis: "approved shop drawings" },
  "steel-a-revised-lead": { lead: 40, certainty: "estimate", price: "1240", currency: "USD", basis: "per ton" },
  "steel-a-alternate-mill": { lead: 36, price: null, conditional: true },
  "steel-a-alternate-confirmed": { lead: 36, certainty: "estimate", price: "1325", currency: "USD", basis: "per ton" },
  "steel-b-initial": { lead: 32, certainty: "estimate", price: "1380", currency: "USD", basis: "per ton", leadBasis: "contract execution" },
  "switchgear-initial": { lead: 30, certainty: "estimate", price: null },
};

type ReplyFact = { field: string; state: string; qualification?: string; evidence: { value?: unknown; quote: string }[] };

function checkReply(label: string, text: string, facts: ReplyFact[], wanted: Wanted | undefined) {
  for (const fact of facts) {
    for (const { quote, value } of fact.evidence) {
      want(`reply ${label}: ${fact.field} quote is in the reply`, text.includes(quote), true);
      if (fact.field === "unit_price" || typeof value === "number") {
        want(`reply ${label}: ${fact.field} ${String(value)} is in its quote`, quote.replace(/,(?=\d{3})/g, "").includes(String(value)), true);
      }
    }
  }
  if (!wanted) return;
  const fact = (field: string) => facts.find((item) => item.field === field);
  const stated = (field: string) => { const found = fact(field); return found && found.state !== "unknown" ? evidenceValue(found.evidence[0]) ?? null : null; };
  if (wanted.lead !== undefined) want(`reply ${label}: lead weeks`, stated("lead_weeks"), wanted.lead);
  if (wanted.certainty !== undefined) want(`reply ${label}: certainty`, stated("certainty"), wanted.certainty);
  if (wanted.price !== undefined) want(`reply ${label}: unit price`, stated("unit_price"), wanted.price);
  if (wanted.currency !== undefined) want(`reply ${label}: currency`, stated("price_currency"), wanted.currency);
  if (wanted.basis !== undefined) want(`reply ${label}: price basis`, stated("price_basis"), wanted.basis);
  if (wanted.leadBasis !== undefined) want(`reply ${label}: lead basis is the supplier's wording`, String(stated("lead_basis") ?? "").includes(wanted.leadBasis), true);
  if (wanted.conditional) {
    const lead = fact("lead_weeks");
    want(`reply ${label}: 36 weeks is never a commitment`, [stated("certainty") === "commitment", lead?.state === "provisional"], [false, false]);
    want(`reply ${label}: the condition on the 36 weeks is carried`,
      Boolean(lead?.qualification) || /\bif\b/i.test(lead?.evidence.map((item) => item.quote).join(" ") ?? ""), true);
    want(`reply ${label}: the need for the mill's written confirmation is carried`,
      facts.some((item) => /confirm/i.test(item.qualification ?? "") || item.evidence.some((entry) => /commitment until/i.test(entry.quote))), true);
  }
}

async function replies(provider: AnthropicMessages, out: string) {
  console.log("\nTrade replies (claude-sonnet-4-6)");
  const dir = path.join(summit, "replies");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".txt")).sort()) {
    const name = file.replace(/\.txt$/, "");
    const text = readFileSync(path.join(dir, file), "utf8").replaceAll("\r\n", "\n");
    // The pilot reads a reply to its own question as a follow-up, so every reply is read both ways.
    for (const mode of [undefined, "followup" as const]) {
      const label = mode ? `${name}.followup` : name;
      const prepared = prepareGmailInterpretation("reply", text, mode);
      const raw = await send(provider, out, "replies", label, prepared.request);
      if (raw === null) continue;
      try {
        const { facts, dropped } = prepared.check(raw);
        record({ path: "replies", name: label, result: "accepted", usage: usageOf(raw),
          reasons: dropped.map((item) => `dropped ${clip(item, 160)}`),
          keys: facts.map((fact) => `${fact.field}: ${fact.state} ${JSON.stringify(fact.evidence.map(evidenceValue))}`) });
        const wanted = replyWanted[name];
        checkReply(label, text, facts, mode && wanted ? { ...wanted, conditional: false } : wanted);
        if (mode && name === "steel-a-alternate-mill") {
          want(`reply ${label}: certainty is never a commitment`, evidenceValue(facts.find((fact) => fact.field === "certainty")?.evidence[0]) === "commitment", false);
          want(`reply ${label}: no add-on taken for a unit price`, facts.some((fact) => fact.field === "unit_price"), false);
        }
      } catch (error) {
        record({ path: "replies", name: label, result: "refused", usage: usageOf(raw), keys: [],
          reasons: [`${error instanceof Error ? error.message : "refused"}${(error as { diagnostic?: string }).diagnostic ? ` (${(error as { diagnostic?: string }).diagnostic})` : ""}`] });
      }
    }
  }
}

async function research(provider: AnthropicMessages, out: string) {
  console.log("\nPublic-source research with web search (claude-sonnet-4-6)");
  const context: ResearchContext = {
    project: { name: "Summit Office Development", jobReference: "SUM-104" },
    packages: [{ code: "steel", scope: "Structural steel framing and steel deck", needByWeek: 48, forecastWeek: null, weeksBeyondNeed: null }],
    risk: [],
    questions: ["What are typical lead times for wide-flange structural steel from US mills?"],
  };
  const raw = await send(provider, out, "research", "steel-lead-time", researchRequest(context, []));
  if (raw === null) return;
  try {
    const found = researchFindings(raw, []);
    record({ path: "research", name: "steel-lead-time", result: "accepted", usage: usageOf(raw),
      keys: [...found.notes.map((note) => `${clip(note.finding, 100)} <${note.citations.map((item) => new URL(item.url).hostname).join(", ")}>`),
        ...found.gaps.map((gap) => `gap: ${clip(gap)}`)],
      reasons: found.dropped ? [`${found.dropped} note(s) dropped by validation`] : [] });
    want("research: at least one cited note", found.notes.length > 0, true);
  } catch (error) {
    record({ path: "research", name: "steel-lead-time", result: "refused", usage: usageOf(raw), keys: [],
      reasons: [error instanceof Error ? clip(error.message, 300) : "refused"] });
  }
}

function groundingFor(code: string, register: ProjectDocumentation | null): InquiryGrounding {
  const directory = readFileSync(path.join(summit, "trade-directory.csv"), "utf8").split("\n").slice(1)
    .find((line) => line.split(",")[2] === code);
  const cells = (directory ?? "").split(",");
  const pkg = register?.packages.find((item) => item.code === code);
  const needBy = pkg?.needBy.state === "supported" ? pkg.needBy.value : null;
  const scope = pkg?.scope.state === "supported" ? pkg.scope.value.text : null;
  const owed = (register?.openItems ?? []).filter((item) => item.affects.includes(code)).map(describeOpenItem);
  const fallback: Record<string, string> = { steel: "Structural steel framing and steel deck", cooling: "Packaged cooling equipment and air handling",
    roofing: "Roof assembly and roof accessories", switchgear: "Main electrical switchgear and distribution",
    glazing: "Unitized curtain wall and storefront glazing" };
  return {
    projectName: "Summit Office Development", jobReference: "SUM-104",
    packageLabel: pkg?.label ?? code, packageCode: code,
    scope: scope ?? fallback[code] ?? code, scopeSource: null,
    needBy: needBy ? `week ${needBy.week} (${needBy.date})` : null,
    readiness: pkg?.readiness.state === "supported" ? pkg.readiness.value : null,
    dependsOn: pkg?.dependsOn.state === "supported" ? pkg.dependsOn.value : null,
    informationNeeded: owed.slice(0, 4),
    counterpart: { company: cells[3] ?? "Counterpart", contactName: cells[4] ?? "Contact", trade: cells[1] ?? code },
    documentNames: ["owner-program.pdf", "milestone-schedule.pdf"], returnBy: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
  };
}

async function draft(provider: AnthropicMessages, out: string, register: ProjectDocumentation | null) {
  console.log("\nInquiry drafting (claude-sonnet-4-6)");
  for (const code of ["steel", "roofing", "cooling", "switchgear", "glazing"]) {
    const grounding = groundingFor(code, register);
    const raw = await send(provider, out, "draft", code, inquiryDraftRequest(grounding));
    if (raw === null) continue;
    try {
      const opening = validateInquiryOpening(raw, grounding);
      record({ path: "draft", name: code, result: "accepted", usage: usageOf(raw),
        keys: [clip(opening.replaceAll("\n", " "), 200), `body ${composeInquiryBody(opening, grounding).length} characters`], reasons: [] });
    } catch (error) {
      record({ path: "draft", name: code, result: "refused", usage: usageOf(raw), keys: [],
        reasons: [error instanceof Error ? clip(error.message, 300) : "refused"] });
    }
  }
}

async function main() {
  loadLocalEnv();
  const { only, out } = args();
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) {
    console.error("ANTHROPIC_API_KEY is not set, so there is nothing to check.");
    process.exit(2);
  }
  const provider = anthropicMessages(key);
  mkdirSync(out, { recursive: true });
  console.log(`Live model check. Raw answers are written to ${out}`);
  let register: ProjectDocumentation | null = null;
  if (only.includes("reader")) register = await reader(provider, out);
  if (only.includes("email")) await email(provider, out);
  if (only.includes("replies")) await replies(provider, out);
  if (only.includes("research")) await research(provider, out);
  if (only.includes("draft")) await draft(provider, out, register);

  console.log("\nExpectations");
  for (const item of expectations) console.log(`  ${item.ok ? "PASS" : "FAIL"}  ${item.name}${item.ok ? "" : ` - ${item.detail}`}`);
  const bad = outcomes.filter((item) => item.result !== "accepted");
  const failed = expectations.filter((item) => !item.ok);
  const tokens = outcomes.reduce((total, item) => ({ input: total.input + (item.usage?.input ?? 0), output: total.output + (item.usage?.output ?? 0) }),
    { input: 0, output: 0 });
  const summary = `${outcomes.length - bad.length}/${outcomes.length} accepted, ${failed.length} of ${expectations.length} expectations failed; `
    + `${tokens.input} input and ${tokens.output} output tokens`;
  console.log(`\n${summary}`);
  save(out, "summary.json", { summary, outcomes, expectations });
  process.exit(bad.length || failed.length ? 1 : 0);
}

await main();
