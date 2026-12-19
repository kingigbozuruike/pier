import { expect, it } from "vitest";
import { interpretFixture, isPackageCode } from "../../src/server/gc-intake/proposal";
import { packageLabel } from "../../src/server/gc-intake/workspace-summary";

const drawing = { artifactId: "drawing", providerSourceId: "drawing-1" };
const sheet = (rows: string[]) => ({
  artifactId: "sheet", providerSourceId: "sheet-1",
  bytes: Buffer.from([
    "package_code,project_name,job_reference,scope,need_by_week,depends_on",
    ...rows,
  ].join("\n")),
});

it("interprets any package the sheet names, in sheet order, with dependencies between any two packages", () => {
  const parsed = interpretFixture(sheet([
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,,steel",
    "switchgear,Summit Office Development,SUM-104,,36,cooling",
    "roofing,Summit Office Development,SUM-104,Roofing,44,steel",
  ]), drawing);
  expect(parsed.packages.map((pkg) => pkg.code)).toEqual(["steel", "cooling", "switchgear", "roofing"]);
  expect(parsed.packages[1]).toMatchObject({
    code: "cooling", state: "provisional",
    scope: { state: "found", value: "Chilled water plant", origin: "source", certainty: "estimate",
      source: { artifactId: "sheet", providerSourceId: "sheet-1", location: "Row 3, scope" } },
    needByWeek: { state: "missing" },
    dependsOn: { state: "found", value: "steel" },
    drawingSpec: { state: "unreadable", source: { location: "Original drawing (not interpreted by fixtures)" } },
  });
  expect(parsed.packages[2]!.dependsOn).toMatchObject({ state: "found", value: "cooling" });
  expect(parsed.identity.name).toMatchObject({ state: "found", value: "Summit Office Development" });
  expect(parsed.identity.jobReference).toMatchObject({ state: "found", value: "SUM-104" });
});

it("keeps reading the two-package sheet the fixtures and demos use", () => {
  const parsed = interpretFixture(sheet([
    "steel,Juniper Civic Annex,GC-1701,Structural steel framing,48,",
    "metal_deck,Juniper Civic Annex,GC-1701,,TBD,steel",
  ]), drawing);
  expect(parsed.packages.map((pkg) => pkg.code)).toEqual(["steel", "metal_deck"]);
  expect(parsed.packages[1]).toMatchObject({ scope: { state: "missing" }, needByWeek: { state: "unreadable" },
    dependsOn: { state: "found", value: "steel" } });
});

it("accepts a single-package sheet and refuses a self-dependency without losing the package", () => {
  const single = interpretFixture(sheet(["switchgear,Depot Expansion,DEP-9,Main switchgear,30,"]), drawing);
  expect(single.packages.map((pkg) => pkg.code)).toEqual(["switchgear"]);
  expect(single.identity.name).toMatchObject({ state: "found", value: "Depot Expansion" });
  expect(single.identity.jobReference).toMatchObject({ state: "found", value: "DEP-9" });
  const selfDependency = interpretFixture(sheet(["paving,Lot Paving,LOT-1,Paving,20,paving"]), drawing);
  expect(selfDependency.packages[0]!.dependsOn).toMatchObject({ state: "unreadable" });
});

it("rejects a malformed, duplicated or empty package set instead of guessing", () => {
  for (const rows of [
    ["Cooling Unit,Name,REF,Scope,12,"],
    ["cooling,Name,REF,Scope,12,", "cooling,Name,REF,Scope,14,"],
    [],
    ["COOLING,Name,REF,Scope,12,"],
  ]) {
    const parsed = interpretFixture(sheet(rows), drawing);
    expect(parsed.packages).toEqual([]);
    expect(parsed.identity.name).toMatchObject({ state: "unreadable" });
  }
});

it("compares project identity across every row, not just the first two", () => {
  const agreed = interpretFixture(sheet([
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,51,steel",
    "switchgear,Summit Office Development,SUM-104,Main switchgear,36,cooling",
  ]), drawing);
  expect(agreed.identity.name).toMatchObject({ state: "found", value: "Summit Office Development" });
  expect(agreed.identity.jobReference).toMatchObject({ state: "found", value: "SUM-104" });

  const nameMismatch = interpretFixture(sheet([
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,51,steel",
    "switchgear,Harbor Market Hall,SUM-104,Main switchgear,36,cooling",
  ]), drawing);
  expect(nameMismatch.identity.name).toMatchObject({ state: "conflicting",
    alternatives: [{ value: "Summit Office Development", source: { location: "Row 2, project_name" } },
      { value: "Harbor Market Hall", source: { location: "Row 4, project_name" } }] });

  const jobMismatch = interpretFixture(sheet([
    "steel,Summit Office Development,SUM-104,Structural steel framing,48,",
    "cooling,Summit Office Development,SUM-104,Chilled water plant,51,steel",
    "switchgear,Summit Office Development,SUM-999,Main switchgear,36,cooling",
  ]), drawing);
  expect(jobMismatch.identity.jobReference).toMatchObject({ state: "conflicting" });
});

it("refuses a dependency cycle across packages", () => {
  for (const rows of [
    ["steel,Name,REF,Scope,48,metal_deck", "metal_deck,Name,REF,Roofing,44,steel"],
    ["steel,Name,REF,Scope,48,framing", "framing,Name,REF,Framing,44,cooling",
      "cooling,Name,REF,Cooling,40,framing"],
  ]) {
    const parsed = interpretFixture(sheet(rows), drawing);
    expect(parsed.packages).toEqual([]);
    expect(parsed.identity.name).toMatchObject({ state: "unreadable" });
  }
  const aciclic = interpretFixture(sheet([
    "steel,Name,REF,Scope,48,", "cooling,Name,REF,Cooling,40,steel", "switchgear,Name,REF,Gear,36,cooling",
  ]), drawing);
  expect(aciclic.packages.map((pkg) => pkg.code)).toEqual(["steel", "cooling", "switchgear"]);
});

it("labels a package from its own token without inventing a trade", () => {
  expect(packageLabel("steel")).toBe("Structural steel");
  expect(packageLabel("metal_deck")).toBe("Metal deck");
  expect(packageLabel("cooling")).toBe("Cooling");
  expect(packageLabel("fire_suppression_riser")).toBe("Fire Suppression Riser");
  expect(isPackageCode("cooling")).toBe(true);
  expect(isPackageCode("Cooling Unit")).toBe(false);
});
