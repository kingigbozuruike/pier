import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requirePackage } from "../../src/server/access";
import { closePool, getPool, withTx } from "../../src/server/db/pool";
import {
  applyMapping,
  createPackage,
  getImport,
  getPackageView,
  insertImport,
  listPackages,
  previewMapping,
  reviewScope,
  savePackage,
  setLineSelected,
  startRevision,
  updateLine,
  uploadTakeoff,
} from "../../src/server/packages/service";
import type { LocalFileStore } from "../../src/server/storage/object-store";
import { suggestMapping } from "../../src/server/takeoff/lines";
import { PROJECT_A, PROJECT_B, avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

afterAll(closePool);

const fixture = readFileSync("tests/fixtures/takeoff-synthetic.csv");
const details = { name: "Concrete accessories", currency: "USD", needBy: "2027-02-15", deliveryBasis: "delivered_to_site" };

let store: LocalFileStore;
beforeAll(async () => {
  store = await tempStore();
});

async function importedPackage() {
  const { id } = await createPackage(avery, PROJECT_A, { name: "Concrete accessories" });
  const upload = await uploadTakeoff(store, avery, id, { filename: "takeoff.csv", bytes: fixture });
  const imp = await getImport(avery, upload.importId);
  const result = await applyMapping(avery, upload.importId, imp.draftLockVersion!, suggestMapping(imp.header));
  return { id, importId: upload.importId, result };
}
const version = async (id: string) => (await getPackageView(avery, id)).revision.lockVersion;

describe("package setup", () => {
  it("creates a package with an empty draft revision and saves incomplete details", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Rebar" });
    let view = await getPackageView(avery, id);
    expect(view.revision).toMatchObject({ revisionNo: 1, status: "draft", currency: null, lockVersion: 1 });
    await savePackage(avery, id, 1, { name: "Rebar and mesh", currency: "", needBy: "2027-03-01" });
    view = await getPackageView(avery, id);
    expect(view.pkg.name).toBe("Rebar and mesh");
    expect(view.revision).toMatchObject({ needBy: "2027-03-01", currency: null, lockVersion: 2 });
    expect((await listPackages(avery, PROJECT_A)).map((p) => p.id)).toContain(id);
  });

  it("returns field errors and rejects a stale version", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Stale check" });
    await expect(savePackage(avery, id, 1, { name: "", currency: "XXX", needBy: "2027-02-30" })).rejects.toMatchObject({
      code: "validation",
      fieldErrors: { name: expect.any(String), currency: expect.any(String), needBy: expect.any(String) },
    });
    await savePackage(avery, id, 1, details);
    await expectAppError(savePackage(avery, id, 1, details), "conflict");
  });

  it("hides packages from other orgs and from non-members", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Private" });
    for (const actor of [sam, jordan]) {
      await expectAppError(getPackageView(actor, id), "not_found");
      await expectAppError(savePackage(actor, id, 1, details), "not_found");
      await expectAppError(uploadTakeoff(store, actor, id, { filename: "t.csv", bytes: fixture }), "not_found");
      await expectAppError(reviewScope(actor, id, 1, { okToSource: true }), "not_found");
      await expectAppError(startRevision(actor, id), "not_found");
    }
    await expectAppError(listPackages(sam, PROJECT_A), "not_found");
    await expectAppError(createPackage(sam, PROJECT_A, { name: "x" }), "not_found");
    await expectAppError(getPackageView(avery, unknownId()), "not_found");
  });
});

describe("takeoff import", () => {
  it("stores every source row and adds no lines until a mapping is confirmed", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Upload only" });
    const upload = await uploadTakeoff(store, avery, id, { filename: "takeoff.csv", bytes: fixture });
    expect(upload.replay).toBe(false);
    const { rows } = await getPool().query(`select count(*)::int as n from csv_raw_rows where import_id = $1`, [upload.importId]);
    expect(rows[0].n).toBe(7);
    expect((await getPackageView(avery, id)).lines).toEqual([]);

    const imp = await getImport(avery, upload.importId);
    const preview = await previewMapping(avery, upload.importId, suggestMapping(imp.header));
    expect(preview.totals).toEqual({ rows: 7, ready: 4, needsAttention: 2, blank: 1 });
    expect(preview.rows.find((r) => r.rowNumber === 5)!.issues[0]).toMatch(/"twelve"/);
    expect((await getPackageView(avery, id)).lines).toEqual([]);
    for (const actor of [sam, jordan]) {
      await expectAppError(getImport(actor, upload.importId), "not_found");
      await expectAppError(previewMapping(actor, upload.importId, suggestMapping(imp.header)), "not_found");
      await expectAppError(applyMapping(actor, upload.importId, 1, suggestMapping(imp.header)), "not_found");
    }
  });

  it("keeps row references, valid duplicates and problem rows; reports the blank row", async () => {
    const { id, result } = await importedPackage();
    expect(result).toMatchObject({ added: 6, needsAttention: 2, blank: 1 });
    const { lines, imports } = await getPackageView(avery, id);
    expect(lines.map((l) => l.sourceRowNumber)).toEqual([2, 3, 4, 5, 6, 8]);
    expect(lines.every((l) => l.sourceFilename === "takeoff.csv")).toBe(true);
    expect(lines[0]).toMatchObject({ description: "Rebar #5, grade 60", quantity: "1200", unit: "LF", selected: true });
    // Two legitimate identical-looking lines: both kept, both in scope, each warned.
    expect(lines[1]).toMatchObject({ selected: true, lookAlikePositions: [3] });
    expect(lines[2]).toMatchObject({ selected: true, lookAlikePositions: [2] });
    // Invalid quantity: kept out of scope with its raw value and a reason.
    expect(lines[3]).toMatchObject({ quantity: null, rawQuantity: "twelve", selected: false });
    expect(lines[3]!.issues[0]).toMatch(/plain positive number/);
    expect(lines[4]).toMatchObject({ description: 'Form release agent "low VOC"', quantity: "12.5" });
    expect(lines[5]).toMatchObject({ selected: false, issues: ["Unit is missing"] });
    expect(imports[0]).toMatchObject({ rowCount: 7, blankRowCount: 1, mapped: true });
  });

  it("reopens the prior import on exact file replay and never adds its rows twice", async () => {
    const { id, importId } = await importedPackage();
    const again = await uploadTakeoff(store, avery, id, { filename: "renamed.csv", bytes: fixture });
    expect(again).toEqual({ importId, replay: true });
    const imp = await getImport(avery, importId);
    expect(imp.appliedMapping).not.toBeNull();
    await expectAppError(applyMapping(avery, importId, imp.draftLockVersion!, suggestMapping(imp.header)), "conflict");
    expect((await getPackageView(avery, id)).lines).toHaveLength(6);
    const { rows } = await getPool().query(`select count(*)::int as n from csv_imports where package_id = $1`, [id]);
    expect(rows[0].n).toBe(1);
    // The same bytes in a different package are a separate import.
    const other = await createPackage(avery, PROJECT_A, { name: "Other" });
    expect((await uploadTakeoff(store, avery, other.id, { filename: "takeoff.csv", bytes: fixture })).replay).toBe(false);
  });

  it("rejects bad files and bad mappings without storing lines", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Bad input" });
    const up = (filename: string, text: string | Buffer) =>
      uploadTakeoff(store, avery, id, { filename, bytes: Buffer.isBuffer(text) ? text : Buffer.from(text) });
    await expectAppError(up("a.csv", ""), "validation");
    await expectAppError(up("a.csv", "only,a,header\n"), "validation");
    await expectAppError(up("a.xlsx", "a,b\n1,2\n"), "validation");
    await expectAppError(up("a.csv", Buffer.from("%PDF-1.7 not a csv")), "validation");
    const { rows } = await getPool().query(`select count(*)::int as n from csv_imports where package_id = $1`, [id]);
    expect(rows[0].n).toBe(0);

    const ok = await up("a.csv", "Description,Qty,Unit\nPipe,1,EA\n");
    const mapping = { itemRef: null, description: 0, spec: null, quantity: 1, unit: null, notes: null };
    await expect(applyMapping(avery, ok.importId, 1, mapping)).rejects.toMatchObject({
      code: "validation",
      fieldErrors: { unit: expect.any(String) },
    });
    await expectAppError(applyMapping(avery, ok.importId, 99, { ...mapping, unit: 2 }), "conflict");
  });
});

describe("scope review", () => {
  it("edits a line with field history, then lets it into scope", async () => {
    const { id } = await importedPackage();
    const bad = (await getPackageView(avery, id)).lines[3]!;
    await expectAppError(setLineSelected(avery, id, await version(id), bad.id, true), "validation");
    await expect(
      updateLine(avery, id, await version(id), bad.id, { description: bad.description, quantity: "1,200", unit: "SHT" }),
    ).rejects.toMatchObject({ fieldErrors: { quantity: expect.any(String) } });
    await updateLine(avery, id, await version(id), bad.id, {
      itemRef: bad.itemRef,
      description: bad.description,
      spec: bad.spec,
      quantity: "12",
      unit: "SHT",
    });
    await setLineSelected(avery, id, await version(id), bad.id, true);
    const line = (await getPackageView(avery, id)).lines[3]!;
    expect(line).toMatchObject({ quantity: "12", rawQuantity: "twelve", selected: true, edited: true, issues: [] });
    const { rows } = await getPool().query(
      `select field, old_value, new_value from takeoff_line_edits where takeoff_line_id = $1 order by id`,
      [bad.id],
    );
    expect(rows).toEqual([
      { field: "quantity", old_value: null, new_value: "12" },
      { field: "selected", old_value: "false", new_value: "true" },
    ]);
    // A line in scope cannot be emptied.
    await expect(
      updateLine(avery, id, await version(id), bad.id, { description: "", quantity: "12", unit: "SHT" }),
    ).rejects.toMatchObject({ fieldErrors: { description: expect.any(String) } });
    // A stale page cannot change the line.
    await expectAppError(setLineSelected(avery, id, 1, bad.id, false), "conflict");
  });

  it("keeps line breaks in values the buyer did not change", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Multiline" });
    const bytes = Buffer.from('Description,Qty,Unit,Spec\n"Sleeve\nanchor",x,EA,"ASTM A1\nType 2"\n');
    const upload = await uploadTakeoff(store, avery, id, { filename: "m.csv", bytes });
    await applyMapping(avery, upload.importId, 1, { itemRef: null, description: 0, spec: 3, quantity: 1, unit: 2, notes: null });
    const line = (await getPackageView(avery, id)).lines[0]!;
    // What a single-line input submits: the line breaks are gone.
    await updateLine(avery, id, await version(id), line.id, { description: "Sleeveanchor", spec: "ASTM A1Type 2", quantity: "4", unit: "EA" });
    const after = (await getPackageView(avery, id)).lines[0]!;
    expect(after).toMatchObject({ description: "Sleeve\nanchor", spec: "ASTM A1\nType 2", quantity: "4" });
    const { rows } = await getPool().query(`select field from takeoff_line_edits where takeoff_line_id = $1`, [line.id]);
    expect(rows).toEqual([{ field: "quantity" }]);
  });

  it("requires currency, a line in scope and confirmation", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Not ready" });
    await expect(reviewScope(avery, id, 1, { okToSource: false })).rejects.toMatchObject({
      fieldErrors: { currency: expect.any(String), lines: expect.any(String), okToSource: expect.any(String) },
    });
  });

  it("freezes reviewed scope; a later change starts a new revision and leaves the old one intact", async () => {
    const { id } = await importedPackage();
    await savePackage(avery, id, await version(id), details);
    await expectAppError(reviewScope(avery, id, 1, { okToSource: true }), "conflict");
    expect(await reviewScope(avery, id, await version(id), { okToSource: true })).toEqual({ revisionNo: 1 });

    const reviewed = await getPackageView(avery, id);
    expect(reviewed.revision).toMatchObject({ status: "reviewed", reviewedByName: "Avery Chen" });
    const v = reviewed.revision.lockVersion;
    await expectAppError(savePackage(avery, id, v, details), "conflict");
    await expectAppError(setLineSelected(avery, id, v, reviewed.lines[0]!.id, false), "conflict");
    await expectAppError(uploadTakeoff(store, avery, id, { filename: "b.csv", bytes: Buffer.from("a,b,c\n1,2,3\n") }), "conflict");
    // The database refuses too, independent of the service.
    const db = getPool();
    await expect(db.query(`update package_revisions set currency = 'CAD' where id = $1`, [reviewed.revision.id])).rejects.toThrow(/immutable/);
    await expect(db.query(`update takeoff_lines set selected = false where id = $1`, [reviewed.lines[0]!.id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from takeoff_lines where id = $1`, [reviewed.lines[0]!.id])).rejects.toThrow(/immutable/);

    expect(await startRevision(avery, id)).toEqual({ revisionNo: 2 });
    await expectAppError(startRevision(avery, id), "conflict");
    const draft = await getPackageView(avery, id);
    expect(draft.revision).toMatchObject({ revisionNo: 2, status: "draft", currency: "USD", needBy: "2027-02-15" });
    // No version an earlier draft ever had can act on the new draft.
    expect(draft.revision.lockVersion).toBeGreaterThan(v);
    for (let stale = 1; stale <= v; stale++) {
      await expectAppError(reviewScope(avery, id, stale, { okToSource: true }), "conflict");
    }
    expect(draft.lines).toHaveLength(6);
    expect(draft.lines[0]!.id).not.toBe(reviewed.lines[0]!.id);
    expect(draft.lines[0]!.sourceRowNumber).toBe(2);
    await setLineSelected(avery, id, draft.revision.lockVersion, draft.lines[0]!.id, false);

    const old = await getPackageView(avery, id, 1);
    expect(old.isLatest).toBe(false);
    expect(old.lines.map((l) => [l.id, l.selected])).toEqual(reviewed.lines.map((l) => [l.id, l.selected]));
    expect((await getPackageView(avery, id)).lines[0]!.selected).toBe(false);
  });

  it("does not let a package in another org's project be reached through a known id", async () => {
    const theirs = await createPackage(sam, PROJECT_B, { name: "Southgate package" });
    await expectAppError(getPackageView(avery, theirs.id), "not_found");
    const mine = await importedPackage();
    const line = (await getPackageView(avery, mine.id)).lines[0]!;
    // A line id from one package cannot be edited through another package.
    const other = await createPackage(avery, PROJECT_A, { name: "Other" });
    await expectAppError(setLineSelected(avery, other.id, 1, line.id, false), "not_found");
    await expectAppError(updateLine(sam, theirs.id, 1, line.id, { description: "x", quantity: "1", unit: "EA" }), "not_found");
  });
});

describe("takeoff upload regressions", () => {
  it("keeps a row wider than its headings out of scope until the buyer checks it", async () => {
    // QA baseline: "1,000" split into quantity 1 and unit 000, with FT hidden, and went into scope.
    const { id } = await createPackage(avery, PROJECT_A, { name: "Ragged takeoff" });
    const bytes = Buffer.from("Description,Quantity,Unit\nTHHN copper wire,1,000,FT\nConduit,10,EA,\n");
    const upload = await uploadTakeoff(store, avery, id, { filename: "ragged-takeoff.csv", bytes });
    const imp = await getImport(avery, upload.importId);
    const mapping = suggestMapping(imp.header);
    const preview = await previewMapping(avery, upload.importId, mapping);
    expect(preview.totals).toMatchObject({ needsAttention: 1, ready: 1 });
    expect(preview.rows[0]!.issues).toEqual([expect.stringMatching(/Row has 4 cells under 3 headings.*extra "FT"/)]);
    // A trailing empty cell is not a shape problem.
    expect(preview.rows[1]!.issues).toEqual([]);

    await applyMapping(avery, upload.importId, imp.draftLockVersion!, mapping);
    let view = await getPackageView(avery, id);
    const [wire, conduit] = view.lines;
    expect(wire).toMatchObject({ selected: false, quantity: "1", unit: "000" });
    expect(wire!.issues[0]).toMatch(/shifted columns/);
    expect(conduit).toMatchObject({ selected: true, issues: [] });
    await expectAppError(setLineSelected(avery, id, view.revision.lockVersion, wire!.id, true), "validation");
    await expect(getPool().query(`update takeoff_lines set selected = true where id = $1`, [wire!.id])).rejects.toThrow(
      /takeoff_lines_shape_checked/,
    );

    await updateLine(avery, id, view.revision.lockVersion, wire!.id, { description: "THHN copper wire", quantity: "1000", unit: "FT" });
    view = await getPackageView(avery, id);
    expect(view.lines[0]).toMatchObject({ quantity: "1000", unit: "FT", issues: [] });
    await setLineSelected(avery, id, view.revision.lockVersion, wire!.id, true);
    const { rows } = await getPool().query(
      `select field, old_value, new_value from takeoff_line_edits where takeoff_line_id = $1 order by id`,
      [wire!.id],
    );
    expect(rows.map((r) => r.field)).toEqual(["quantity", "unit", "source_shape_issue", "selected"]);
    expect(rows[2]).toMatchObject({ old_value: expect.stringMatching(/4 cells/), new_value: null });
  });

  it("lets the buyer confirm unchanged values of a wide row by saving the line", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Wide but right" });
    const bytes = Buffer.from("Description,Quantity,Unit\nAnchor bolt,40,EA,see note\n");
    const upload = await uploadTakeoff(store, avery, id, { filename: "wide.csv", bytes });
    const imp = await getImport(avery, upload.importId);
    await applyMapping(avery, upload.importId, imp.draftLockVersion!, suggestMapping(imp.header));
    let view = await getPackageView(avery, id);
    expect(view.lines[0]!.issues).toHaveLength(1);
    await updateLine(avery, id, view.revision.lockVersion, view.lines[0]!.id, { description: "Anchor bolt", quantity: "40", unit: "EA" });
    view = await getPackageView(avery, id);
    expect(view.lines[0]!.issues).toEqual([]);
  });

  it("stores one artifact when the identical file arrives twice at the same moment", async () => {
    const { id } = await createPackage(avery, PROJECT_A, { name: "Concurrent upload" });
    const bytes = Buffer.from(`Description,Qty,UOM\n${Array.from({ length: 500 }, (_, i) => `Item ${i},${i + 1},EA`).join("\n")}\n`);
    const count = async () =>
      (await getPool().query(`select count(*)::int as n from artifacts where sha256 = encode(sha256($1::bytea), 'hex')`, [bytes])).rows[0].n;
    const results = await Promise.all([
      uploadTakeoff(store, avery, id, { filename: "same.csv", bytes }),
      uploadTakeoff(store, avery, id, { filename: "same.csv", bytes }),
    ]);
    expect(new Set(results.map((r) => r.importId)).size).toBe(1);
    expect(results.map((r) => r.replay).sort()).toEqual([false, true]);
    expect(await count()).toBe(1);

    // The path a request takes when it passed the pre-check before the other one committed.
    const pkg = await requirePackage(getPool(), avery, id);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const late = await withTx((tx) => insertImport(tx, store, avery, pkg, { filename: "same.csv", bytes }, sha));
    expect(late).toEqual({ importId: results[0]!.importId, replay: true });
    expect(await count()).toBe(1);
    const audits = await getPool().query(`select count(*)::int as n from audit_events where event_type = 'takeoff.uploaded' and package_id = $1`, [id]);
    expect(audits.rows[0].n).toBe(1);
  });
});
