import { describe, expect, it } from "vitest";
import { canonicalHash, canonicalJson } from "../../src/server/sourcing/canonical";
import {
  DEFAULT_ROUTING_POLICY,
  PLANNER_VERSION,
  chooseContact,
  classifyLine,
  normalizeText,
  planSourcing,
  type PlanningInput,
  type PlanningSupplier,
} from "../../src/server/sourcing/planner";

const id = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
const WIRE = { id: id(901), code: "wire", name: "Wire", terms: ["wire", "building wire", "cable"] };
const DEVICES = { id: id(902), code: "devices", name: "Devices", terms: ["receptacle", "wire nut"] };
const LIGHTING = { id: id(903), code: "lighting", name: "Lighting", terms: ["fixture", "cable tray light"] };

const line = (n: number, description: string, spec: string | null = null) => ({
  id: id(n),
  position: n,
  sourceRowNumber: n + 1,
  itemRef: null,
  description,
  spec,
  quantity: "10",
  unit: "EA",
});

const supplier = (n: number, over: Partial<PlanningSupplier> = {}): PlanningSupplier => ({
  id: id(500 + n),
  name: `Supplier ${n}`,
  capabilities: [{ categoryId: WIRE.id, excludedTerms: [] }],
  servicePostalPrefixes: ["787"],
  preferences: [],
  contacts: [{ id: id(700 + n), name: `Contact ${n}`, email: `c${n}@s${n}.example`, rfqDefault: false }],
  ...over,
});

const input = (over: Partial<PlanningInput> = {}): PlanningInput => ({
  plannerVersion: PLANNER_VERSION,
  policy: DEFAULT_ROUTING_POLICY,
  job: {
    currency: "USD",
    needBy: "2027-03-01",
    deliveryBasis: "delivered_to_site",
    deliveryLocation: "Site",
    deliveryPostalCode: "78701",
    responseDue: null,
  },
  lines: [line(1, "THHN building wire 12 AWG")],
  excludedLines: [],
  lookAlikes: [],
  categories: [WIRE, DEVICES],
  suppliers: [supplier(1), supplier(2)],
  ...over,
});

describe("normalizeText", () => {
  it("folds case, accents and punctuation to single spaces", () => {
    expect(normalizeText("  THHN/THWN-2  Câble, 12-AWG ")).toBe("thhn thwn 2 cable 12 awg");
    expect(normalizeText("Ø 25 µm Кабель")).toBe("ø 25 μm кабель");
  });
});

describe("classifyLine", () => {
  it("matches whole words only", () => {
    expect(classifyLine(line(1, "Wireless access point"), [WIRE]).kind).toBe("unclassified");
  });
  it("prefers the most specific matching term", () => {
    expect(classifyLine(line(1, "Wire nut, assorted"), [WIRE, DEVICES])).toMatchObject({ kind: "classified", categoryId: DEVICES.id, matchedTerms: ["wire nut"] });
  });
  it("reports equally specific matches as ambiguous instead of guessing", () => {
    const result = classifyLine(line(1, "Fixture with cable"), [WIRE, LIGHTING]);
    expect(result.kind).toBe("ambiguous");
  });
  it("searches the specification too", () => {
    expect(classifyLine(line(1, "Item 7", "Building wire, black"), [WIRE])).toMatchObject({ kind: "classified" });
  });
});

describe("chooseContact", () => {
  const c = (n: number, rfqDefault = false) => ({ id: id(n), name: `C${n}`, email: `c${n}@x.example`, rfqDefault });
  it("uses the designated RFQ contact, else the only contact, never a guess", () => {
    expect(chooseContact([c(1), c(2, true)])).toMatchObject({ contact: { id: id(2) }, reason: "designated_rfq_contact" });
    expect(chooseContact([c(1)])).toMatchObject({ contact: { id: id(1) }, reason: "only_active_contact" });
    expect(chooseContact([c(1), c(2)])).toEqual({ reason: "rfq_contact_not_designated" });
    expect(chooseContact([])).toEqual({ reason: "no_active_contact" });
  });
});

describe("planSourcing", () => {
  it("is independent of input order and yields byte-identical output", () => {
    const base = input({
      lines: [line(1, "Building wire"), line(2, "Receptacle 20A"), line(3, "Cable 14/2")],
      suppliers: [1, 2, 3, 4, 5, 6].map((n) => supplier(n, { capabilities: [{ categoryId: WIRE.id, excludedTerms: [] }, { categoryId: DEVICES.id, excludedTerms: [] }] })),
    });
    const shuffled = { ...base, lines: [...base.lines].reverse(), suppliers: [...base.suppliers].reverse(), categories: [...base.categories].reverse() };
    expect(canonicalJson(planSourcing(shuffled))).toBe(canonicalJson(planSourcing(base)));
    expect(canonicalHash(planSourcing(base))).toBe(canonicalHash(planSourcing(base)));
  });

  it("invites at most the policy maximum, ranking preferred suppliers first", () => {
    const suppliers = [1, 2, 3, 4, 5].map((n) =>
      supplier(n, n === 5 ? { preferences: [{ categoryId: WIRE.id, preference: "preferred", reason: "Good history" }] } : {}),
    );
    const lot = planSourcing(input({ suppliers })).lots[0]!;
    expect(lot.coverage).toBe("ready");
    expect(lot.invitedCount).toBe(4);
    expect(lot.candidates[0]).toMatchObject({ supplierId: id(505), rank: 1, decision: "invited" });
    expect(lot.candidates[4]).toMatchObject({ rank: 5, decision: "eligible_not_invited" });
    expect(lot.candidates[4]!.reasons).toContain("over_competitor_limit");
  });

  it("excludes with a reason: do-not-use, excluded spec, area, contact", () => {
    const out = planSourcing(
      input({
        lines: [line(1, "Building wire", "Aluminum conductor")],
        suppliers: [
          supplier(1, { preferences: [{ categoryId: null, preference: "do_not_use", reason: "Late" }] }),
          supplier(2, { capabilities: [{ categoryId: WIRE.id, excludedTerms: ["Aluminum"] }] }),
          supplier(3, { servicePostalPrefixes: ["100"] }),
          supplier(4, { servicePostalPrefixes: [] }),
          supplier(5, { contacts: [] }),
          supplier(6, { capabilities: [{ categoryId: DEVICES.id, excludedTerms: [] }] }),
        ],
      }),
    );
    const lot = out.lots[0]!;
    expect(Object.fromEntries(lot.candidates.map((c) => [c.supplierName, c.reasons]))).toEqual({
      "Supplier 1": ["contractor_do_not_use"],
      "Supplier 2": ["cannot_supply_lines"],
      "Supplier 3": ["outside_service_area"],
      "Supplier 4": ["service_area_unknown"],
      "Supplier 5": ["no_active_contact"],
    });
    expect(lot.coverage).toBe("no_eligible_supplier");
    expect(out.proposedRequests).toEqual([]);
    expect(out.exceptions.map((e) => e.kind)).toEqual(["no_eligible_supplier"]);
  });

  it("lets a category-specific do-not-use override a global preference", () => {
    const lot = planSourcing(
      input({
        suppliers: [
          supplier(1, {
            preferences: [
              { categoryId: null, preference: "preferred", reason: "Generally good" },
              { categoryId: WIRE.id, preference: "do_not_use", reason: "Bad wire batches" },
            ],
          }),
        ],
      }),
    ).lots[0]!;
    expect(lot.candidates[0]).toMatchObject({ decision: "excluded", reasons: ["contractor_do_not_use"] });
  });

  it("marks thin coverage instead of inventing competition", () => {
    const out = planSourcing(input({ suppliers: [supplier(1)] }));
    expect(out.lots[0]).toMatchObject({ coverage: "thin", eligibleCount: 1, invitedCount: 1 });
    expect(out.exceptions).toEqual([expect.objectContaining({ kind: "thin_coverage", severity: "warning", lotNo: 1 })]);
  });

  it("keeps unknown, ambiguous and incomplete lines visible and out of every lot", () => {
    const out = planSourcing(
      input({
        categories: [WIRE, DEVICES, LIGHTING],
        lines: [line(1, "Building wire"), line(2, "Seismic kit"), line(3, "Fixture cable")],
        excludedLines: [{ id: id(4), position: 4, sourceRowNumber: 5, issues: ["Quantity is missing"] }],
      }),
    );
    expect(out.lots.flatMap((l) => l.lines.map((x) => x.lineId))).toEqual([id(1)]);
    expect(out.exceptions.map((e) => [e.kind, e.lineId])).toEqual([
      ["incomplete_line", id(4)],
      ["unclassified_line", id(2)],
      ["ambiguous_category", id(3)],
    ]);
    expect(out.summary).toMatchObject({ linesInScope: 3, linesInLots: 1, linesNeedingAttention: 3 });
  });

  it("never merges look-alike lines; it warns once per group", () => {
    const out = planSourcing(
      input({
        lines: [line(1, "Building wire"), line(2, "Building wire"), line(3, "Building wire")],
        lookAlikes: [[id(3), id(1), id(2)]],
      }),
    );
    expect(out.lots[0]!.lines).toHaveLength(3);
    expect(out.proposedRequests[0]!.lineIds).toEqual([id(1), id(2), id(3)]);
    const warnings = out.exceptions.filter((e) => e.kind === "look_alike_lines");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.detail).toEqual({ lineIds: [id(1), id(2), id(3)] });
  });

  it("keeps exception messages within the stored limit for long values and large look-alike groups", () => {
    const desc = "Unmatched widget ".repeat(70);
    const many = Array.from({ length: 5000 }, (_, i) => line(i + 2, "Building wire"));
    const out = planSourcing(
      input({
        lines: [line(1, desc), ...many],
        excludedLines: [{ id: id(9001), position: 9001, sourceRowNumber: 9002, issues: Array(40).fill("Unit is missing ".repeat(5)) }],
        lookAlikes: [many.map((l) => l.id)],
      }),
    );
    for (const e of out.exceptions) expect(e.message.length).toBeLessThanOrEqual(1000);
    const unclassified = out.exceptions.find((e) => e.kind === "unclassified_line")!;
    expect(unclassified.message).toMatch(/^Line 1 .*"Unmatched widget .*…" matches no material category/);
    const emoji = planSourcing(input({ lines: [line(1, `${"x".repeat(118)}🔌 unmatched`)] }));
    const quotedEmoji = emoji.exceptions.find((e) => e.kind === "unclassified_line")!.message;
    expect(quotedEmoji).toContain(`"${"x".repeat(118)}🔌…"`);
    expect(quotedEmoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    const lookAlike = out.exceptions.find((e) => e.kind === "look_alike_lines")!;
    expect(lookAlike.message).toMatch(/^5000 lines \(2, 3, 4, 5, 6, 7, 8, 9, 10, 11 and 4990 more\) look the same/);
    expect(lookAlike.detail.lineIds).toHaveLength(5000);
  });

  it("skips the service-area check for pickup and requires a postal code otherwise", () => {
    const pickup = planSourcing(input({ job: { ...input().job, deliveryBasis: "supplier_pickup", deliveryPostalCode: null }, suppliers: [supplier(1, { servicePostalPrefixes: [] })] }));
    expect(pickup.lots[0]!.candidates[0]!.reasons).toContain("pickup_no_area_check");
    const noPostal = planSourcing(input({ job: { ...input().job, deliveryPostalCode: null } }));
    expect(noPostal.lots[0]!.candidates[0]!.reasons).toEqual(["no_delivery_postal_code"]);
  });

  it("groups one request per supplier across lots with exact line ids", () => {
    const both = [{ categoryId: WIRE.id, excludedTerms: [] }, { categoryId: DEVICES.id, excludedTerms: [] }];
    const out = planSourcing(input({ lines: [line(1, "Building wire"), line(2, "Receptacle")], suppliers: [supplier(1, { capabilities: both }), supplier(2)] }));
    const s1 = out.proposedRequests.find((r) => r.supplierId === id(501))!;
    expect(s1).toMatchObject({ lotNos: [1, 2], lineIds: [id(2), id(1)].sort() });
    expect(out.proposedRequests.find((r) => r.supplierId === id(502))).toMatchObject({ lotNos: [2], lineIds: [id(1)] });
  });

  it("refuses input pinned for another planner version", () => {
    expect(() => planSourcing({ ...input(), plannerVersion: "planner-0" })).toThrow(/pinned for planner-0/);
  });
});
