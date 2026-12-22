import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { decideIntake, ingestSyntheticFixture } from "../../src/server/gc-intake/service";
import { openGcProject, getProjectDocumentation, readProjectDocuments } from "../../src/server/project-intake/service";
import { readDocumentWithModel } from "../../src/server/project-intake/reading";
import { requireFixtureOperator } from "../../src/server/gc-intake/service";
import { gcFixture } from "../fixtures/gc-intake/mailbox";
import { programMarkdown, schematicNarrative, summitDocuments } from "../fixtures/project-intake/summit";
import { avery, expectAppError, jordan, sam, tempStore } from "./helpers";

/** Summit projects this file opens, put aside at the end so another file can open the same email. */
const summitProjects: string[] = [];

afterAll(async () => {
  if (!summitProjects.length) return;
  await getPool().query(
    `update projects set name = name || ' (intake run)', job_reference = null
      where org_id = $1 and id = any($2::uuid[])`, [avery.orgId, summitProjects]);
});


/**
 * The document reading shares Pier's one aggregate interpretation ledger. This file mocks the
 * ledger's writes — as the live-path tests do — so it never spends another file's budget or leaves
 * reservations behind; the reservation it asks for is still recorded and asserted here.
 */
const reservations: number[] = [];
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async (_actor: unknown, micros: number) => {
    if (micros < 1 || micros > 6_000_000) throw new Error("Interpretation cost cannot be bounded");
    reservations.push(micros);
    return `reservation-${reservations.length}`;
  },
  releaseInterpretationBudget: async () => undefined,
  haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined,
}));

beforeAll(() => reservations.splice(0));
afterAll(() => { reservations.splice(0); });

type Messages = NonNullable<NonNullable<Parameters<typeof readProjectDocuments>[3]>["provider"]>["messages"];

const envelope = (value: unknown) => ({
  id: `msg_${randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant", model: "claude-haiku-4-5",
  stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(value) }],
  usage: { input_tokens: 400, output_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
});

const emptyProject = {
  name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null,
};

const narrative = schematicNarrative();
/**
 * A model fixture that cites the real fixture text. The prompt carries numbered, non-blank lines,
 * so a fixture quote is the line itself and lands on the line number the prompt gave it.
 */
function readingFor(filename: string, line: (needle: string) => { line: number; quote: string }) {
  if (filename === "summit-owner-program.md") {
    return {
      document_type: "program",
      project: {
        name: { ...line("# Summit Office Development"), text: "Summit Office Development" },
        job_reference: null,
        location: { ...line("Location:"), text: "2400 Summit Parkway, Boise, Idaho" },
        owner: { ...line("Owner:"), text: "Breakwater Holdings" },
        architect: { ...line("Architect of record:"), text: "Hollis & Park Architects" },
        start_date: { ...line("Notice to proceed"), date: "2027-01-04" },
      },
      packages: [],
      information_needed: ["The owner has not decided whether the parking level will include electric vehicle charging."],
    };
  }
  if (filename === "summit-schematic-narrative.md") {
    return {
      document_type: "schematic",
      project: emptyProject,
      packages: [{
        label: "Structural steel", code: "steel",
        scope: { ...line("The gravity frame is ordinary moment frames"), text: "ordinary moment frames" },
        quantity: { ...line("The steel package is approximately"), quote: "approximately 2,700 short tons",
          value: 2700, unit: "short tons" },
        need_by: null, depends_on: null,
        readiness: { ...line("The structural design is at schematic stage"), state: "schematic" },
      }],
      information_needed: ["The mill order is not released."],
    };
  }
  if (filename === "summit-preliminary-schedule.csv") {
    return {
      document_type: "schedule",
      project: { ...emptyProject, start_date: { ...line("Notice to proceed"), date: "2027-01-04" } },
      packages: [
        { label: "Structural steel", code: "steel", scope: null, quantity: null,
          need_by: { ...line("Structural steel required on site"), date: "2027-11-29" }, depends_on: null, readiness: null },
        { label: "Roofing", code: "roofing", scope: null, quantity: null,
          need_by: { ...line("Roofing required on site"), date: "2027-12-13" }, depends_on: null, readiness: null },
      ],
      information_needed: [],
    };
  }
  if (filename === "summit-electrical-spec.pdf") {
    return {
      document_type: "specification",
      project: emptyProject,
      packages: [{
        label: "Electrical switchgear", code: "switchgear",
        scope: line("A. Main-tie-main switchgear lineup"), quantity: null, need_by: null,
        depends_on: null, readiness: null,
      }],
      information_needed: ["The utility coordination study is not complete."],
    };
  }
  if (!filename.endsWith(".xlsx")) {
    return { document_type: "correspondence", project: emptyProject, packages: [], information_needed: [] };
  }
  return {
    document_type: "package_list",
    project: emptyProject,
    packages: [
      { label: "Structural steel", code: "steel",
        scope: { ...line("Structural steel"), text: "Hot-rolled structural frame for six storeys" },
        quantity: { ...line("Structural steel"), quote: "2650,short tons", value: 2650, unit: "short tons" },
        need_by: { ...line("Structural steel"), date: "2027-11-29" },
        depends_on: null, readiness: null },
      { label: "Metal deck", code: "metal_deck", scope: line("Metal deck"), quantity: null, need_by: null,
        depends_on: { ...line("Metal deck"), code: "steel" }, readiness: null },
      { label: "Cooling equipment", code: "cooling", scope: line("Cooling equipment"), quantity: null, need_by: null,
        depends_on: { ...line("Cooling equipment"), code: "metal_deck" }, readiness: null },
      { label: "Electrical switchgear", code: "switchgear", scope: line("Electrical switchgear"), quantity: null,
        need_by: null, depends_on: null, readiness: null },
      { label: "Roofing", code: "roofing", scope: line("Roofing"), quantity: null, need_by: null,
        depends_on: { ...line("Roofing"), code: "metal_deck" }, readiness: null },
    ],
    information_needed: [],
  };
}

function stubProvider(overrides: Record<string, unknown> = {}) {
  const messages = vi.fn<Messages>(async (request: { messages: readonly { readonly content: string }[] }) => {
    const payload = JSON.parse(request.messages[0]!.content) as {
      document: { filename: string }; lines: { line: number; text: string }[];
    };
    const filename = payload.document.filename;
    const line = (needle: string) => {
      const hit = payload.lines.find((item) => item.text.includes(needle));
      if (!hit) throw new Error(`Fixture prompt has no line containing ${needle}`);
      return { line: hit.line, quote: hit.text };
    };
    return envelope(overrides[filename] ?? readingFor(filename, line));
  });
  return { messages, provider: { kind: "anthropic-messages" as const, messages } };
}

it("opens a project from the short form and reads its documents into a cited register", async () => {
  reservations.splice(0);
  const store = await tempStore();
  await requireFixtureOperator(getPool(), avery);
  const opened = await openGcProject(store, avery, {
    profile: { name: "Summit Office Development", jobReference: "SUM-104", location: "2400 Summit Parkway, Boise, Idaho",
      owner: "Breakwater Holdings", architect: "Hollis & Park Architects", projectType: "office", phase: "schematic" },
    documents: summitDocuments(),
  });
  const { project, documentIds } = opened;
  summitProjects.push(project.id);
  expect(documentIds).toHaveLength(5);

  const before = await getProjectDocumentation(avery, project.id);
  expect(before.project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104",
    location: "2400 Summit Parkway, Boise, Idaho", projectType: "office", phase: "schematic" });
  expect(before.documents.map((document) => document.filename)).toEqual([
    "summit-owner-program.md", "summit-schematic-narrative.md", "summit-preliminary-schedule.csv",
    "summit-electrical-spec.pdf", "summit-package-list.xlsx",
  ]);
  expect(before.documents.every((document) => document.reading.state === "unread")).toBe(true);
  expect(before.pending).toBe(5);
  expect(before.register.informationNeeded.map((item) => item.text)).toContain(
    "Not read yet: read the documents to classify them and propose packages.");

  const { messages, provider } = stubProvider();
  const result = await readProjectDocuments(avery, project.id, store, { enabled: true, provider });
  // Reading also seeds the project's own register, one row per cited package.
  expect(result).toMatchObject({ read: 5, unreadable: 0, pending: 0, proposed: 5, seeded: 5 });
  expect(messages).toHaveBeenCalledTimes(5);
  expect(reservations).toHaveLength(5);
  expect(Math.max(...reservations)).toBeLessThan(500_000);

  const after = await getProjectDocumentation(avery, project.id);
  expect(after.documents.map((document) => document.reading.state === "read" && document.reading.reading.documentType))
    .toEqual(["program", "schematic", "schedule", "specification", "package_list"]);
  expect(after.register.startDate.state === "supported" ? after.register.startDate.value : null).toBe("2027-01-04");
  expect(after.register.projectFields.owner.state === "supported" ? after.register.projectFields.owner.value : null)
    .toEqual({ text: "Breakwater Holdings", extracted: true });

  const codes = after.register.packages.map((pkg) => pkg.code);
  expect(codes).toEqual(["cooling", "metal_deck", "roofing", "steel", "switchgear"]);
  const steel = after.register.packages.find((pkg) => pkg.code === "steel")!;
  expect(steel.quantity.state).toBe("conflicting");
  expect(steel.needBy.state === "supported" ? steel.needBy.value : null)
    .toEqual({ date: "2027-11-29", week: 48 });
  expect(steel.needBy.state === "supported" ? steel.needBy.evidence.map((item) => item.document) : [])
    .toContain("summit-preliminary-schedule.csv");
  expect(steel.scope.state).toBe("conflicting");
  // Both scopes are kept and the disagreement is flagged; the package list speaks first because it is
  // the document that states what is bought, and the narrative's design intent follows.
  expect(steel.scope.state === "conflicting" ? steel.scope.alternatives.map((item) => item.value.text) : [])
    .toEqual(["Hot-rolled structural frame for six storeys", "ordinary moment frames"]);
  expect(steel.readiness.state === "supported" ? steel.readiness.value : null).toBe("schematic");
  expect(steel.ambiguities).toContain("Documents disagree about the scope.");

  // The register rows carry the reading's provenance, so the GC workspace shows the same packages.
  const seeded = await getPool().query<{ label: string; package_code: string; source: string; source_label: string;
    need_by_date: string | null; need_by_week: number | null; readiness: string | null; depends_on: string | null;
    documents: { document: string; line: number }[] }>(
    `select label, package_code, source, source_label, to_char(need_by_date, 'YYYY-MM-DD') as need_by_date,
            need_by_week, readiness, depends_on, documents
       from gc_package_register where org_id = $1 and project_id = $2 order by package_code`,
    [avery.orgId, project.id]);
  expect(seeded.rows.map((row) => row.package_code)).toEqual(["cooling", "metal_deck", "roofing", "steel", "switchgear"]);
  expect(seeded.rows.every((row) => row.source === "documents")).toBe(true);
  const seededSteel = seeded.rows.find((row) => row.package_code === "steel")!;
  expect(seededSteel).toMatchObject({ need_by_date: "2027-11-29", need_by_week: 48, readiness: "schematic" });
  expect(seededSteel.source_label).toMatch(/summit-[a-z-]+\.(md|csv|pdf|xlsx) · line \d+/);
  expect(seededSteel.documents.length).toBeGreaterThan(0);
  // A second read changes nothing: the register a person may have reviewed is never rewritten.
  const reread = await readProjectDocuments(avery, project.id, store, { enabled: true, provider });
  expect(reread.seeded).toBe(0);

  const cooling = after.register.packages.find((pkg) => pkg.code === "cooling")!;
  expect(cooling.dependsOn.state === "supported" ? cooling.dependsOn.value : null).toBe("metal_deck");
  expect(cooling.ambiguities).toEqual([]);
  const roofing = after.register.packages.find((pkg) => pkg.code === "roofing")!;
  expect(roofing.needBy.state === "supported" ? roofing.needBy.value.week : null).toBe(50);
  expect(after.register.informationNeeded.map((item) => item.text))
    .toContain("The owner has not decided whether the parking level will include electric vehicle charging.");

  const switchgear = after.register.packages.find((pkg) => pkg.code === "switchgear")!;
  expect(switchgear.scope.state === "conflicting" ? switchgear.scope.alternatives
    .flatMap((item) => item.evidence.map((evidence) => evidence.document)) : [])
    .toContain("summit-electrical-spec.pdf");

  // Reading again is a no-op: an accepted reading is never replaced.
  expect(await readProjectDocuments(avery, project.id, store, { enabled: true, provider }))
    .toMatchObject({ read: 0, unreadable: 0, pending: 0 });
});

it("reads a project document once even when two people click read at the same time", async () => {
  reservations.splice(0);
  const store = await tempStore();
  const { project } = await openGcProject(store, avery, {
    profile: { name: `Concurrent ${randomUUID().slice(0, 8)}` },
    documents: [
      { filename: "summit-owner-program.md", bytes: Buffer.from(programMarkdown(), "utf8") },
      { filename: "summit-schematic-narrative.md", bytes: Buffer.from(schematicNarrative(), "utf8") },
    ],
  });
  const { messages, provider } = stubProvider();
  const [first, second] = await Promise.all([
    readProjectDocuments(avery, project.id, store, { enabled: true, provider }),
    readProjectDocuments(avery, project.id, store, { enabled: true, provider }),
  ]);
  expect(messages).toHaveBeenCalledTimes(2);
  expect(first.read + second.read).toBe(2);
  expect(reservations).toHaveLength(2);
  const view = await getProjectDocumentation(avery, project.id);
  expect(view.documents.every((document) => document.reading.state !== "unread")).toBe(true);
});

it("lets the real pilot owner admin read documents, not just seeded synthetic identities", async () => {
  const store = await tempStore();
  const owner = { ...avery, userId: "00000000-0000-4000-b000-0000000000aa", displayName: "Pilot Owner" };
  await getPool().query(
    `insert into users (id, email, display_name, is_synthetic) values ($1, $2, $3, false) on conflict (id) do nothing`,
    [owner.userId, "owner@pilot.example", owner.displayName]);
  await getPool().query(
    `insert into memberships (org_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing`,
    [owner.orgId, owner.userId]);
  const { project } = await openGcProject(store, owner, {
    profile: { name: `Pilot owner ${randomUUID().slice(0, 8)}` },
    documents: [{ filename: "summit-owner-program.md", bytes: Buffer.from(programMarkdown(), "utf8") }],
  });
  const { provider } = stubProvider();
  expect(await readProjectDocuments(owner, project.id, store, { enabled: true, provider }))
    .toMatchObject({ read: 1, unreadable: 0, pending: 0 });
  const view = await getProjectDocumentation(owner, project.id);
  expect(view.documents[0]!.reading.state).toBe("read");
});

it("refuses a usage report whose cache tokens outrun the reserved input", async () => {
  const overrun = {
    kind: "anthropic-messages" as const,
    messages: async () => ({
      id: "msg_cache", type: "message", role: "assistant", model: "claude-haiku-4-5", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ document_type: "other", project: emptyProject, packages: [], information_needed: [] }) }],
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 9_000_000 },
    }),
  };
  await expect(readDocumentWithModel(avery, "doc.md", programMarkdown(), { enabled: true, provider: overrun }))
    .rejects.toThrow(/usage mismatch/);
});

it("keeps what a reading verified, drops the fact it cannot, and records a reading with nothing left as unreadable", async () => {
  const store = await tempStore();
  const { project } = await openGcProject(store, avery, {
    profile: { name: `Document refusal ${randomUUID().slice(0, 8)}` },
    documents: [{ filename: "summit-schematic-narrative.md", bytes: Buffer.from(narrative, "utf8") }],
  });
  const { provider } = stubProvider({
    "summit-schematic-narrative.md": {
      document_type: "schematic", project: emptyProject,
      packages: [{ label: "Structural steel", code: "steel", scope: { line: 1, quote: "A 34-week mill lead time" },
        quantity: null, need_by: null, depends_on: null, readiness: null }],
      information_needed: [],
    },
  });
  expect(await readProjectDocuments(avery, project.id, store, { enabled: true, provider }))
    .toMatchObject({ read: 1, unreadable: 0, pending: 0 });
  const view = await getProjectDocumentation(avery, project.id);
  expect(view.documents[0]!.reading).toMatchObject({ state: "read",
    reading: { dropped: [expect.stringMatching(/quote for Structural steel scope is not in the document/)] } });
  expect(view.register.packages.map((pkg) => [pkg.code, pkg.scope.state])).toEqual([["steel", "missing"]]);

  const second = await openGcProject(store, avery, {
    profile: { name: `Document nothing left ${randomUUID().slice(0, 8)}` },
    documents: [{ filename: "summit-schematic-narrative.md", bytes: Buffer.from(narrative, "utf8") }],
  });
  const empty = stubProvider({
    "summit-schematic-narrative.md": {
      document_type: "schematic",
      project: { ...emptyProject, name: { line: 1, quote: "A project that is not in this file" } },
      packages: [], information_needed: [],
    },
  });
  expect(await readProjectDocuments(avery, second.project.id, store, { enabled: true, provider: empty.provider }))
    .toMatchObject({ read: 0, unreadable: 1, pending: 0 });
  const nothing = await getProjectDocumentation(avery, second.project.id);
  expect(nothing.documents[0]!.reading).toMatchObject({ state: "unreadable" });
  expect(nothing.register.packages).toEqual([]);
});

it("refuses a document set it cannot read, and only the project operator may open one", async () => {
  const store = await tempStore();
  await expectAppError(openGcProject(store, avery, {
    profile: { name: "Summit unsupported" },
    documents: [{ filename: "summit-photo.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }],
  }), "validation");
  await expectAppError(openGcProject(store, avery, {
    profile: { name: "Summit renamed" },
    documents: [{ filename: "summit-table.csv", bytes: Buffer.from("%PDF-1.7 not really", "utf8") }],
  }), "validation");
  await expectAppError(openGcProject(store, avery, { profile: { name: "" }, documents: [] }), "validation");
  await expectAppError(openGcProject(store, jordan, { profile: { name: "Summit buyer" }, documents: [] }), "not_found");
  const { project } = await openGcProject(store, avery, { profile: { name: `Tenancy ${randomUUID().slice(0, 8)}` }, documents: [] });
  await expectAppError(getProjectDocumentation(sam, project.id), "not_found");
});

it("attaches the project-email sources to the same project record", async () => {
  const store = await tempStore();
  const mailbox = randomUUID();
  await getPool().query(`insert into sourcing_mailboxes (id,org_id,provider,address,display_name,enabled,created_by)
    values ($1,$2,'synthetic',$3,'Fixture mailbox',true,$4)`,
  [mailbox, avery.orgId, `${mailbox}@fictional.example.invalid`, avery.userId]);
  const { review } = await ingestSyntheticFixture(store, avery, mailbox, gcFixture(randomUUID()));
  const projectName = `Juniper Civic Annex ${randomUUID().slice(0, 8)}`;
  const decided = await decideIntake(avery, review.id, {
    kind: "create", name: projectName, jobReference: `GC-${randomUUID().slice(0, 8)}`,
    proposalSha256: review.proposalSha256, reason: "Reviewed the fictional project email",
  });
  const projectId = decided.decision?.projectId;
  expect(projectId).toBeTruthy();
  const view = await getProjectDocumentation(avery, projectId!);
  expect(view.documents.map((document) => [document.filename, document.source])).toEqual([
    ["project-intake.eml", "email"], ["packages.csv", "email"], ["steel-drawing.pdf", "email"],
  ]);
  expect(view.documents.every((document) => document.reading.state === "unread")).toBe(true);

  // Reading an email attachment works the same way: the drawing has no text and is reported so.
  const { provider } = stubProvider();
  const result = await readProjectDocuments(avery, projectId!, store, { enabled: true, provider });
  expect(result.read + result.unreadable).toBe(3);
  const after = await getProjectDocumentation(avery, projectId!);
  const drawing = after.documents.find((document) => document.filename === "steel-drawing.pdf")!;
  expect(drawing.reading.state).toBe("unreadable");
  // Only one enabled synthetic mailbox may exist for the sourcing approval tests that come later.
  await getPool().query("update sourcing_mailboxes set enabled = false where id = $1", [mailbox]);
  await closePool();
});
