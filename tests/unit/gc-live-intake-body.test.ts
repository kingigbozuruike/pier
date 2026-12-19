import { expect, it } from "vitest";
import { readBodyPackageTable } from "../../src/server/gc-intake/body-packages";

const header = "package_code,project_name,job_reference,scope,need_by_week,depends_on";
const body = (...lines: string[]) => ["Fictional project note.", "", ...lines].join("\n");

it("reads an explicit package table from the body and nothing else", () => {
  const read = readBodyPackageTable(body(header,
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,,steel",
    "switchgear,Summit Office Development,SUM-104,Main switchgear,36,cooling"));
  expect(read).toEqual({ state: "found", packages: [
    { code: "steel", scope: "Structural steel framing", needByWeek: 48, dependsOn: null, location: "Body line 4" },
    { code: "cooling", scope: "Chilled water plant", needByWeek: null, dependsOn: "steel", location: "Body line 5" },
    { code: "switchgear", scope: "Main switchgear", needByWeek: 36, dependsOn: "cooling", location: "Body line 6" },
  ] });
});

it("stops at the first line that is not a package row", () => {
  const read = readBodyPackageTable(body(header,
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "",
    "Regards,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,50,steel"));
  expect(read.state).toBe("found");
  expect(read.state === "found" ? read.packages.map((item) => item.code) : []).toEqual(["steel"]);
});

it("says nothing was read when there is no explicit table", () => {
  for (const text of [
    "We need structural steel and metal deck by week 48.",
    body("package_code,project_name,scope", "steel,Summit,Structural steel"),
    body(header, "Regards,"),
  ]) {
    const read = readBodyPackageTable(text);
    expect(read.state).toBe("not_read");
    if (read.state === "not_read") expect(read.reason).toMatch(/No explicit package table|no rows/);
  }
});

it("refuses a duplicate code, an unreadable week or a dependency loop instead of guessing", () => {
  const duplicate = readBodyPackageTable(body(header,
    "steel,Summit,SUM-104,Structural steel,48,", "steel,Summit,SUM-104,Structural steel,48,"));
  expect(duplicate).toMatchObject({ state: "not_read", reason: "The body names package steel more than once" });

  const badWeek = readBodyPackageTable(body(header, "steel,Summit,SUM-104,Structural steel,TBD,"));
  expect(badWeek).toMatchObject({ state: "not_read", reason: "Row 4 has an unreadable need-by week" });

  const cycle = readBodyPackageTable(body(header,
    "steel,Summit,SUM-104,Structural steel,48,metal_deck",
    "metal_deck,Summit,SUM-104,Roofing,44,steel"));
  expect(cycle).toMatchObject({ state: "not_read", reason: "The package table in the body has a dependency loop" });

  const badCode = readBodyPackageTable(body(header, "Steel Framing,Summit,SUM-104,Structural steel,48,"));
  expect(badCode.state).toBe("not_read");
});
