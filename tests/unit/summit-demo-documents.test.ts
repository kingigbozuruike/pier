import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readAttachmentText } from "../../src/server/gc-intake/attachment-text";
import { readBodyPackageTable } from "../../src/server/gc-intake/body-packages";
import { parseCsv } from "../../src/server/takeoff/csv";

const directory = "docs/demo/summit";
const file = (name: string) => readFileSync(`${directory}/${name}`);
const text = (name: string) => file(name).toString("utf8");
const weekOne = Date.UTC(2027, 0, 4);
const weekDate = (week: number) => new Date(weekOne + (week - 1) * 7 * 86_400_000).toISOString().slice(0, 10);

const expected = [
  { code: "steel", needByWeek: 48, dependsOn: null },
  { code: "roofing", needByWeek: 52, dependsOn: "steel" },
  { code: "cooling", needByWeek: 54, dependsOn: null },
  { code: "switchgear", needByWeek: 56, dependsOn: "cooling" },
  { code: "glazing", needByWeek: 58, dependsOn: "steel" },
];

describe("the Summit demonstration document set", () => {
  it("reads each PDF back through the reader the intake uses", async () => {
    const documents = {
      "owner-program.pdf": ["SRD-2614-PGM-003", "Target milestones", "Phase 1 shell and core substantial completion"],
      "architect-schematic-design.pdf": ["HPA-2614-SD-100", "2. Structural", "3. Mechanical", "4. Electrical",
        "5. Roofing and envelope", "6. Glazing and curtain wall", "Missing information and procurement gaps"],
      "milestone-schedule.pdf": ["SRD-2614-SCH-001", "Milestones", "Package procurement requirements",
        "M-03 48 2027-11-29 Structural steel first delivery to site"],
    };
    for (const [name, phrases] of Object.entries(documents)) {
      const read = await readAttachmentText({ mimeType: "application/pdf", bytes: file(name) });
      expect(read.state, name).toBe("text_read");
      const readText = read.state === "text_read" ? read.text : "";
      for (const phrase of phrases) expect(readText, `${name} should carry ${phrase}`).toContain(phrase);
      expect(read.state === "text_read" && read.truncated, name).toBe(false);
    }
  });

  it("names every design gap the trade replies refer to", async () => {
    const read = await readAttachmentText({ mimeType: "application/pdf", bytes: file("architect-schematic-design.pdf") });
    const readText = read.state === "text_read" ? read.text : "";
    for (const gap of ["GI-01", "ST-02", "ST-03", "EL-05", "ME-04", "EN-06", "RO-07", "GL-08", "ME-09"]) {
      expect(readText).toContain(gap);
    }
  });

  it("writes the project email as a subject and prose, with no package table in it", () => {
    const message = text("project-email.txt");
    const [subject, ...rest] = message.split("\n\n");
    const body = rest.join("\n\n");
    expect(subject).toBe("Subject: Summit Office Development SUM-104: schematic design package for procurement");
    expect(subject).toContain("SUM-104");
    expect(subject).toContain("Summit Office Development");
    expect(subject).toContain("schematic design package");
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4_096);
    const lines = body.split("\n");
    expect(lines.some((line) => line.includes("package_code"))).toBe(false);
    expect(lines.some((line) => line.split(",").length >= 6)).toBe(false);
    expect(readBodyPackageTable(body).state).toBe("not_read");
    for (const document of ["SRD-2614-PGM-003 Rev 3", "HPA-2614-SD-100 Rev 0", "SRD-2614-SCH-001 Rev A"]) {
      expect(body).toContain(document);
    }
    expect(body).toContain("Project name: Summit Office Development");
    expect(body).toContain("Job reference: SUM-104");
    expect(body).toContain("week 48, which is\nMonday 29 November 2027");
    expect(body).toMatch(/Two questions, please/);
    expect(body).toContain("Please reply by 23 December 2026");
    expect(body).toContain("Dana Whitfield AIA");
  });

  it("states every package, its required-on-site week and its dependency in the attached documents", async () => {
    const program = text("owner-program.md");
    for (const row of expected) {
      expect(program).toContain(`| ${row.code} |`);
      expect(program).toContain(`week ${row.needByWeek} (${weekDate(row.needByWeek)}) | ${row.dependsOn ?? "-"} |`);
    }
    const read = await readAttachmentText({ mimeType: "application/pdf", bytes: file("milestone-schedule.pdf") });
    const schedulePdf = read.state === "text_read" ? read.text : "";
    for (const row of expected) {
      const line = schedulePdf.split("\n").find((candidate) => candidate.startsWith(`${row.code} `));
      expect(line, `the schedule PDF should carry ${row.code}`).toBeDefined();
      expect(line).toContain(String(row.needByWeek));
      expect(line).toContain(weekDate(row.needByWeek));
      expect(line!.endsWith(row.dependsOn ?? "-")).toBe(true);
    }
  });

  it("keeps the schedule CSV on the packages, weeks and dates the program states", () => {
    const csv = parseCsv(file("milestone-schedule.csv"));
    const packages = csv.rows.filter((row) => row.cells[0] === "package").map((row) => ({
      code: row.cells[1]!, phase: row.cells[3]!, startWeek: Number(row.cells[6]!),
      startDate: row.cells[7]!, needByWeek: Number(row.cells[8]!), needByDate: row.cells[9]!,
      completeWeek: Number(row.cells[10]!), dependsOn: row.cells[11] ?? "",
    }));
    expect(packages.map((row) => ({ code: row.code, needByWeek: row.needByWeek,
      dependsOn: row.dependsOn || null }))).toEqual(expected);
    for (const row of packages) {
      expect(row.needByDate).toBe(weekDate(row.needByWeek));
      expect(row.startDate).toBe(weekDate(row.startWeek));
      expect(row.startWeek).toBeLessThan(row.needByWeek);
      expect(row.completeWeek).toBeGreaterThanOrEqual(row.needByWeek);
      expect(row.phase).toMatch(/^Phase/);
    }
    const milestones = csv.rows.filter((row) => row.cells[0] === "milestone");
    expect(milestones.length).toBeGreaterThanOrEqual(10);
    for (const row of milestones) {
      expect(row.cells[5]).toBe(weekDate(Number(row.cells[4]!)));
    }
    for (const week of [1, 48, 60, 86, 96, 102]) {
      expect(milestones.map((row) => row.cells[4])).toContain(String(week));
    }
  });

  it("lists one approved counterparty per trade, on reachable test inboxes", () => {
    const csv = parseCsv(file("trade-directory.csv"));
    const rows = csv.rows.map((row) => Object.fromEntries(csv.header.map((heading, index) => [heading, row.cells[index] ?? ""])));
    const approved = rows.filter((row) => row.status === "approved");
    expect(approved).toHaveLength(6);
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(1);
    const emails = rows.map((row) => row.email);
    expect(new Set(emails).size).toBe(emails.length);
    for (const email of approved.map((row) => row.email)) {
      expect(email).toMatch(/^kingparamount101\+[a-z0-9-]+@gmail\.com$/);
    }
    const covered = new Set(approved.flatMap((row) => row.package_codes!.split(";").flatMap((codes) => codes.split(" "))));
    for (const code of ["steel", "cooling", "switchgear", "roofing", "glazing"]) expect(covered).toContain(code);
    expect(approved.filter((row) => row.package_codes === "steel")).toHaveLength(2);
    for (const row of approved) {
      expect(row.contact_name).not.toBe("");
      expect(row.contact_title).not.toBe("");
      expect(row.company).not.toBe("");
    }
  });

  it("keeps every reply inside the live intake text bound, with labelled facts that parse", () => {
    const replies = readdirSync(`${directory}/replies`).filter((name) => name.endsWith(".txt"));
    expect(replies.length).toBeGreaterThanOrEqual(6);
    for (const name of replies) {
      const body = text(`replies/${name}`);
      expect(Buffer.byteLength(body), name).toBeLessThanOrEqual(4_096);
      expect(body, name).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
      const lead = /^Lead weeks: (.+)$/m.exec(body);
      if (lead) expect(Number(lead[1]), name).toBeGreaterThanOrEqual(1);
      if (lead) expect(Number(lead[1]), name).toBeLessThanOrEqual(156);
      const certainty = /^Certainty: (.+)$/m.exec(body);
      if (certainty) expect(["estimate", "commitment"], name).toContain(certainty[1]);
      if (/^Unit price: /m.test(body)) expect(body, name).toMatch(/^Price currency: [A-Z]{3}$/m);
      if (/^Unit price: /m.test(body)) expect(body, name).toMatch(/^Price basis: .+$/m);
    }
  });

  it("states the 34-week estimate, its 40-week revision and the alternate route", () => {
    expect(text("replies/steel-a-initial.txt")).toMatch(/^Lead weeks: 34$/m);
    expect(text("replies/steel-a-revised-lead.txt")).toMatch(/^Lead weeks: 40$/m);
    expect(text("replies/steel-a-revised-lead.txt")).toContain("36-week rolling position");
    expect(text("replies/mechanical-design-readiness.txt")).toContain("EN-06");
    expect(text("replies/steel-b-initial.txt")).toMatch(/^Lead weeks: 32$/m);
  });
});
