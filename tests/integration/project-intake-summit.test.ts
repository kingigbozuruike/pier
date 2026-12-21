import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { getProjectDocumentation, openGcProject, readProjectDocuments } from "../../src/server/project-intake/service";
import { avery, tempStore } from "./helpers";

/**
 * The Summit Office Development set (docs/demo/summit) is the demonstration's real input: an owner
 * program, an architect's schematic narrative as a PDF and the preliminary schedule as a CSV with
 * the GC's own columns. This run holds a model reading to those actual documents and checks the
 * register it produces against the weeks the schedule itself states.
 */
const reservations: number[] = [];
vi.mock("../../src/server/gc-intake/interpretation-budget", () => ({
  reserveInterpretationBudget: async (_actor: unknown, micros: number) => {
    reservations.push(micros);
    return `reservation-${reservations.length}`;
  },
  releaseInterpretationBudget: async () => undefined,
  haltInterpretationBudget: async () => undefined,
  recordInterpretationUsage: async () => undefined,
}));

const summit = async (name: string) => readFile(path.join(process.cwd(), "docs/demo/summit", name));
const envelope = (value: unknown) => ({
  id: `msg_${randomUUID().replaceAll("-", "")}`, type: "message", role: "assistant", model: "claude-haiku-4-5",
  stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(value) }],
  usage: { input_tokens: 900, output_tokens: 300 },
});

const emptyProject = { name: null, job_reference: null, location: null, owner: null, architect: null, start_date: null };
const labels: Record<string, string> = { steel: "Structural steel framing", roofing: "Roof assembly",
  cooling: "Cooling equipment", switchgear: "Electrical switchgear", glazing: "Curtain wall and glazing" };

/** The projects this file opened, so it puts its own rows aside and no one else's. */
const opened: string[] = [];

afterAll(async () => {
  // Another file reads the same Summit email, and a second project with that name or job reference is
  // refused by design, so the rows this file opened are renamed at the end of it.
  if (opened.length) {
    await getPool().query(
      `update projects set name = name || ' (summit run)', job_reference = null
        where org_id = $1 and id = any($2::uuid[])`, [avery.orgId, opened]);
  }
  await closePool();
});

it("reads the Summit Office demonstration set into a cited register that matches its own schedule", async () => {
  const store = await tempStore();
  const documents = [
    { filename: "owner-program.md", bytes: await summit("owner-program.md") },
    { filename: "milestone-schedule.csv", bytes: await summit("milestone-schedule.csv") },
    { filename: "architect-schematic-design.pdf", bytes: await summit("architect-schematic-design.pdf") },
  ];
  const { project } = await openGcProject(store, avery, {
    profile: { name: "Summit Office Development", jobReference: "SUM-104",
      location: "1180 Kestrel Parkway, Summit Ridge, Colorado", owner: "Summit Ridge Development LLC",
      architect: "Halstead & Pike Architects", projectType: "office", phase: "schematic" },
    documents,
  });

  const packages = ["cooling", "glazing", "roofing", "steel", "switchgear"] as const;
  const weeks: Record<string, string> = { steel: "2027-11-29", roofing: "2027-12-27", cooling: "2028-01-10",
    switchgear: "2028-01-24", glazing: "2028-02-07" };
  const depends: Record<string, string> = { roofing: "steel", switchgear: "cooling", glazing: "steel" };
  const provider = {
    kind: "anthropic-messages" as const,
    messages: async (request: { messages: readonly { readonly content: string }[] }) => {
      const payload = JSON.parse(request.messages[0]!.content) as {
        document: { filename: string }; lines: { line: number; text: string }[];
      };
      const line = (needle: string) => {
        const hit = payload.lines.find((item) => item.text.includes(needle));
        if (!hit) throw new Error(`Summit prompt has no line containing ${needle}`);
        return { line: hit.line, quote: hit.text };
      };
      if (payload.document.filename === "owner-program.md") {
        return envelope({
          document_type: "program",
          project: { ...emptyProject,
            name: { ...line("# Summit Office Development"), text: "Summit Office Development" },
            location: { ...line("- Site:"), text: "1180 Kestrel Parkway, Summit Ridge, Colorado" },
            owner: { ...line("- Owner: Summit Ridge Development"), text: "Summit Ridge Development LLC" },
            architect: { ...line("- Architect of record:"), text: "Halstead & Pike Architects" },
            start_date: { ...line("| Notice to proceed | 2027-01-04"), date: "2027-01-04" } },
          packages: [],
          information_needed: ["The cooling load release is owned by the mechanical engineer."],
        });
      }
      if (payload.document.filename === "milestone-schedule.csv") {
        return envelope({
          document_type: "schedule",
          project: emptyProject,
          packages: packages.map((code) => ({
            label: labels[code]!,
            code,
            scope: { ...line(`package,${code}`), text: labels[code]! },
            quantity: null,
            need_by: { ...line(`package,${code}`), date: weeks[code]! },
            depends_on: depends[code] ? { ...line(`package,${code}`), code: depends[code]! } : null,
            readiness: null,
          })),
          information_needed: [],
        });
      }
      return envelope({
        document_type: "schematic",
        project: emptyProject,
        packages: [
          { label: "Structural steel framing", code: "steel",
            scope: { ...line("structural steel"), text: "structural steel frame on drilled pier foundations" },
            quantity: null, need_by: null, depends_on: null,
            readiness: { ...line("structural steel"), state: "schematic" } },
          { label: "Curtain wall and glazing", code: "glazing",
            scope: { ...line("unitized curtain wall"), text: "unitized curtain wall" },
            quantity: null, need_by: null, depends_on: null,
            readiness: { ...line("unitized curtain wall"), state: "design_development" } },
        ],
        information_needed: ["The mill order list is not issued (gap ST-02)."],
      });
    },
  };

  opened.push(project.id);
  const result = await readProjectDocuments(avery, project.id, store, { enabled: true, provider });
  expect(result).toMatchObject({ read: 3, unreadable: 0, pending: 0 });
  expect(reservations).toHaveLength(3);

  const view = await getProjectDocumentation(avery, project.id);
  expect(view.documents.map((document) => document.reading.state === "read" && document.reading.reading.documentType))
    .toEqual(["program", "schedule", "schematic"]);
  expect(view.register.startDate.state === "supported" ? view.register.startDate.value : null).toBe("2027-01-04");
  expect(view.register.projectFields.location.state === "supported" ? view.register.projectFields.location.value : null)
    .toEqual({ text: "1180 Kestrel Parkway, Summit Ridge, Colorado", extracted: true });
  expect(view.register.projectFields.owner.state === "supported" ? view.register.projectFields.owner.value : null)
    .toEqual({ text: "Summit Ridge Development LLC", extracted: true });

  const register = new Map(view.register.packages.map((pkg) => [pkg.code, pkg]));
  expect([...register.keys()]).toEqual([...packages]);
  for (const code of packages) {
    const pkg = register.get(code)!;
    expect(pkg.needBy.state === "supported" ? pkg.needBy.value : null).toEqual({
      date: weeks[code], week: { steel: 48, roofing: 52, cooling: 54, switchgear: 56, glazing: 58 }[code],
    });
    expect(pkg.needBy.state === "supported" ? pkg.needBy.evidence[0] : null)
      .toMatchObject({ document: "milestone-schedule.csv" });
  }
  const value = <T>(field: { state: "supported"; value: T } | { state: "conflicting" } | { state: "missing" }) =>
    field.state === "supported" ? field.value : null;
  expect(value(register.get("roofing")!.dependsOn)).toBe("steel");
  expect(value(register.get("switchgear")!.dependsOn)).toBe("cooling");
  expect(value(register.get("steel")!.readiness)).toBe("schematic");
  const steelScope = register.get("steel")!.scope;
  expect(steelScope.state).toBe("conflicting");
  expect(steelScope.state === "conflicting" ? steelScope.alternatives.map((item) => item.value.text) : [])
    .toEqual(["Structural steel framing", "structural steel frame on drilled pier foundations"]);
  expect(steelScope.state === "conflicting" ? steelScope.alternatives
    .flatMap((item) => item.evidence.map((evidence) => evidence.document)) : [])
    .toEqual(["milestone-schedule.csv", "architect-schematic-design.pdf"]);
  expect(view.register.informationNeeded.map((item) => item.text))
    .toContain("The mill order list is not issued (gap ST-02).");
  await closePool();
});
