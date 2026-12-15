/**
 * Synthetic sourcing fixtures: the electrical golden-path takeoff and
 * supplier directory, and a generated ~100-row, five-category scale case.
 * Every name and address is synthetic (.example domains).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { JobContextInput } from "../../../src/server/sourcing/service";
import type { SupplierDirectory } from "../../../src/server/sourcing/directory";

const dir = path.dirname(new URL(import.meta.url).pathname);

export const electricalTakeoff = () => ({
  filename: "electrical-takeoff.csv",
  bytes: readFileSync(path.join(dir, "electrical-takeoff.csv")),
});

export const electricalDirectory = (): SupplierDirectory =>
  JSON.parse(readFileSync(path.join(dir, "electrical-directory.json"), "utf8")) as SupplierDirectory;

export const electricalJob = (overrides: Partial<JobContextInput> = {}): JobContextInput => ({
  jobReference: "NB-ELEC-0001",
  projectName: "Riverside Medical Office (synthetic)",
  packageName: "Electrical rough-in",
  currency: "USD",
  needBy: "2027-03-15",
  deliveryBasis: "delivered_to_site",
  deliveryLocation: "100 Congress Ave, Austin TX (synthetic)",
  deliveryPostalCode: "78701",
  responseDue: "2027-02-20",
  ...overrides,
});

/** The fixed "today" tests run against, so date rules do not drift with the calendar. */
export const FIXTURE_TODAY = "2027-01-10";

const SCALE_CATEGORIES = [
  { code: "scale.wire", name: "Wire (scale)", noun: "copper wire", vendors: 4 },
  { code: "scale.conduit", name: "Conduit (scale)", noun: "emt conduit", vendors: 3 },
  { code: "scale.lighting", name: "Lighting (scale)", noun: "led fixture", vendors: 2 },
  { code: "scale.devices", name: "Devices (scale)", noun: "wiring device", vendors: 4 },
  { code: "scale.gear", name: "Distribution gear (scale)", noun: "panelboard", vendors: 3 },
];

/** About 100 rows across five categories with two to four candidate vendors each. */
export function scaleFixture(rows = 100): { takeoff: { filename: string; bytes: Buffer }; directory: SupplierDirectory } {
  const lines = ["Item,Description,Spec,Qty,UOM,Notes"];
  for (let i = 0; i < rows; i++) {
    const c = SCALE_CATEGORIES[i % SCALE_CATEGORIES.length]!;
    lines.push(`S-${String(i + 1).padStart(3, "0")},${c.noun} item ${i + 1},Type ${i % 7},${10 + i},EA,`);
  }
  const directory: SupplierDirectory = {
    categories: SCALE_CATEGORIES.map((c) => ({ code: c.code, name: c.name, terms: [c.noun] })),
    suppliers: SCALE_CATEGORIES.flatMap((c) =>
      Array.from({ length: c.vendors }, (_, v) => ({
        name: `${c.name} vendor ${v + 1} (synthetic)`,
        contacts: [{ name: `Vendor ${v + 1}`, email: `rfq${v + 1}@${c.code.replace(".", "-")}.example`, rfqDefault: true }],
        capabilities: [{ category: c.code }],
        servicePostalPrefixes: ["787"],
      })),
    ),
  };
  return { takeoff: { filename: "scale-takeoff.csv", bytes: Buffer.from(lines.join("\n") + "\n") }, directory };
}
