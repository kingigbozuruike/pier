import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import {
  applyMapping,
  createPackage,
  getImport,
  getPackageView,
  reviewScope,
  savePackage,
  setLineSelected,
  startRevision,
  uploadTakeoff,
} from "../../src/server/packages/service";
import {
  attestSent,
  createRfq,
  finaliseRfq,
  getRfqView,
  listRfqs,
  reopenRfq,
  saveRfqDraft,
  startRfqRevision,
  takeRfqOutput,
  updateRfqScope,
} from "../../src/server/rfqs/service";
import { createSupplier, listSuppliers, saveContact, setContactArchived } from "../../src/server/suppliers/service";
import { suggestMapping } from "../../src/server/takeoff/lines";
import { PROJECT_A, avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

afterAll(closePool);

const fixture = readFileSync("tests/fixtures/takeoff-synthetic.csv");
const CASCADE = "00000000-0000-4000-d000-000000000001";
const IRONLINE = "00000000-0000-4000-d000-000000000002";
const SUMMIT = "00000000-0000-4000-d000-000000000003";
const TIDEWATER_ORG_B = "00000000-0000-4000-d000-000000000004";
const PRIYA = "00000000-0000-4000-e000-000000000001";

let store: Awaited<ReturnType<typeof tempStore>>;
beforeAll(async () => {
  store = await tempStore();
});

/** A package with a draft takeoff of four lines in scope. */
async function draftPackage(details: Record<string, string> = {}) {
  const { id } = await createPackage(avery, PROJECT_A, { name: "Concrete accessories" });
  const upload = await uploadTakeoff(store, avery, id, { filename: "takeoff.csv", bytes: fixture });
  const imp = await getImport(avery, upload.importId);
  await applyMapping(avery, upload.importId, imp.draftLockVersion!, suggestMapping(imp.header));
  const v = (await getPackageView(avery, id)).revision.lockVersion;
  await savePackage(avery, id, v, { name: "Concrete accessories", currency: "USD", ...details });
  return id;
}
async function reviewedPackage(details: Record<string, string> = { needBy: "2027-02-15", deliveryBasis: "delivered_to_site", deliveryLocation: "Gate 2, 410 Riverside Dr" }) {
  const id = await draftPackage(details);
  await reviewScope(avery, id, (await getPackageView(avery, id)).revision.lockVersion, { okToSource: true });
  return id;
}
const exp = async (rfqId: string) => {
  const { revision } = await getRfqView(avery, rfqId);
  return { revisionNo: revision.revisionNo, version: revision.lockVersion };
};
const draftInput = (view: Awaited<ReturnType<typeof getRfqView>>, patch: Record<string, unknown> = {}) => ({
  contactId: view.revision.contactId,
  needBy: view.revision.needBy,
  deliveryBasis: view.revision.deliveryBasis,
  deliveryLocation: view.revision.deliveryLocation,
  deliveryNotes: view.revision.deliveryNotes,
  respondBy: view.revision.respondBy,
  buyerNote: view.revision.buyerNote,
  lineIds: view.lines.filter((l) => l.included).map((l) => l.takeoffLineId),
  ...patch,
});
async function sentRfq(packageId: string, supplierId = CASCADE) {
  const { id } = await createRfq(avery, packageId, supplierId);
  await finaliseRfq(avery, id, await exp(id));
  await attestSent(avery, id, await exp(id), { sentAt: new Date(), confirmed: true });
  return id;
}

describe("supplier contacts", () => {
  it("are scoped to the buyer's org", async () => {
    const mine = await listSuppliers(avery);
    expect(mine.map((s) => s.id)).toEqual(expect.arrayContaining([CASCADE, IRONLINE, SUMMIT]));
    expect(mine.map((s) => s.id)).not.toContain(TIDEWATER_ORG_B);
    expect((await listSuppliers(sam)).map((s) => s.id)).toEqual([TIDEWATER_ORG_B]);
    await expectAppError(saveContact(sam, CASCADE, null, { name: "X", email: "x@y.example" }), "not_found");
    await expectAppError(saveContact(sam, TIDEWATER_ORG_B, PRIYA, { name: "X", email: "x@y.example" }), "not_found");
    await expectAppError(setContactArchived(sam, PRIYA, true), "not_found");
  });

  it("validates supplier and contact input", async () => {
    const { id } = await createSupplier(avery, { name: "Delta Fasteners (synthetic)" });
    await expect(createSupplier(avery, { name: " delta fasteners (SYNTHETIC) " })).rejects.toMatchObject({
      fieldErrors: { name: expect.stringMatching(/already/) },
    });
    for (const email of ["", "not-an-email", "a@b.example, c@d.example", "Name <a@b.example>"]) {
      await expect(saveContact(avery, id, null, { name: "Dana", email })).rejects.toMatchObject({
        fieldErrors: { email: expect.any(String) },
      });
    }
    const contact = await saveContact(avery, id, null, { name: "Dana Whit", email: "dana@delta.example" });
    await saveContact(avery, id, contact.id, { name: "Dana Whitlock", email: "dana@delta.example", roleTitle: "Sales" });
    const saved = (await listSuppliers(avery)).find((s) => s.id === id)!;
    expect(saved.contacts).toEqual([expect.objectContaining({ name: "Dana Whitlock", roleTitle: "Sales", archived: false })]);
    // Jordan is in the org, so can use the org's suppliers without being on any project.
    await saveContact(jordan, id, null, { name: "Eli Park", email: "eli@delta.example" });
  });
});

describe("RFQ drafts", () => {
  it("need a reviewed scope", async () => {
    const id = await draftPackage();
    await expectAppError(createRfq(avery, id, CASCADE), "conflict");
  });

  it("start from the reviewed scope and are separate per supplier", async () => {
    const pkg = await reviewedPackage();
    const a = await createRfq(avery, pkg, CASCADE);
    const b = await createRfq(avery, pkg, IRONLINE);
    await expectAppError(createRfq(avery, pkg, CASCADE), "conflict");
    await expect(createRfq(avery, pkg, TIDEWATER_ORG_B)).rejects.toMatchObject({ code: "validation" });

    const va = await getRfqView(avery, a.id);
    const vb = await getRfqView(avery, b.id);
    expect(va.reference).toMatch(/^RFQ-[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    expect(va.reference).not.toBe(vb.reference);
    expect(va.revision).toMatchObject({ revisionNo: 1, status: "draft", contactId: PRIYA, needBy: "2027-02-15", packageRevisionNo: 1 });
    expect(va.lines).toHaveLength(4);
    expect(va.lines.every((l) => l.included)).toBe(true);
    expect(va.blockers).toEqual({});

    // Ask Cascade for the rebar only.
    await saveRfqDraft(avery, a.id, await exp(a.id), draftInput(va, { lineIds: [va.lines[0]!.takeoffLineId], buyerNote: "Mill certs required." }));
    const after = await getRfqView(avery, a.id);
    expect(after.lines.map((l) => l.included)).toEqual([true, false, false, false]);
    // Each preview shows only its own supplier, recipient and lines.
    const textA = after.previewText!;
    const textB = (await getRfqView(avery, b.id)).previewText!;
    expect(textA).toContain("To: Priya Nair <priya.nair@cascade-rebar.example>");
    expect(textA).toContain("Rebar #5, grade 60");
    expect(textA).toContain("Mill certs required.");
    expect(textA).toContain(`${after.reference} rev 1`);
    expect(textA).not.toMatch(/Anchor bolt|Ironline|Marcus|Summit/);
    expect(textB).toContain("To: Marcus Bell <marcus.bell@ironline.example>");
    expect(textB).toContain("Anchor bolt 3/4 in x 12 in");
    expect(textB).not.toMatch(/Cascade|Priya|Mill certs/);
    expect(textB).not.toContain(after.reference);
    for (const term of ["Coverage", "Pricing", "Freight, tax", "Substitutions", "lead time", "Validity", "in USD", "15 Feb 2027", "Delivered to site", "not an order"]) {
      expect(textB).toContain(term);
    }
    expect((await listRfqs(avery, pkg)).map((r) => [r.supplierName, r.status, r.lineCount])).toEqual([
      ["Cascade Rebar Supply (synthetic)", "draft", 1],
      ["Ironline Building Materials (synthetic)", "draft", 4],
    ]);
  });

  it("block the final wording while send details are missing", async () => {
    const pkg = await reviewedPackage({});
    const { id } = await createRfq(avery, pkg, CASCADE);
    const view = await getRfqView(avery, id);
    expect(Object.keys(view.blockers).sort()).toEqual(["deliveryBasis", "needBy"]);
    expect(view.previewText).toBeNull();
    await expect(finaliseRfq(avery, id, await exp(id))).rejects.toMatchObject({
      code: "validation",
      fieldErrors: { needBy: expect.any(String), deliveryBasis: expect.any(String) },
    });
    await expectAppError(takeRfqOutput(avery, id, 1, "copy"), "not_found");
    await expectAppError(attestSent(avery, id, await exp(id), { sentAt: new Date(), confirmed: true }), "conflict");

    await saveRfqDraft(avery, id, await exp(id), draftInput(view, { contactId: null, needBy: "2027-03-01", deliveryBasis: "delivered_to_site", lineIds: [] }));
    expect(Object.keys((await getRfqView(avery, id)).blockers).sort()).toEqual(["contactId", "deliveryLocation", "lines"]);
    await saveRfqDraft(avery, id, await exp(id), draftInput(view, { needBy: "2027-03-01", deliveryBasis: "supplier_pickup" }));
    expect((await getRfqView(avery, id)).blockers).toEqual({});
  });

  it("reject bad input, stale pages and other tenants", async () => {
    const pkg = await reviewedPackage();
    const other = await reviewedPackage();
    const { id } = await createRfq(avery, pkg, CASCADE);
    const view = await getRfqView(avery, id);
    const e = await exp(id);
    const foreignLine = (await getPackageView(avery, other)).lines[0]!.id;
    await expect(saveRfqDraft(avery, id, e, draftInput(view, { lineIds: [foreignLine] }))).rejects.toMatchObject({ fieldErrors: { lines: expect.any(String) } });
    await expect(saveRfqDraft(avery, id, e, draftInput(view, { contactId: "00000000-0000-4000-e000-000000000002" }))).rejects.toMatchObject({ fieldErrors: { contactId: expect.any(String) } });
    await expect(saveRfqDraft(avery, id, e, draftInput(view, { needBy: "2027-02-31" }))).rejects.toMatchObject({ fieldErrors: { needBy: expect.any(String) } });
    await saveRfqDraft(avery, id, e, draftInput(view));
    await expectAppError(saveRfqDraft(avery, id, e, draftInput(view)), "conflict");
    await expectAppError(finaliseRfq(avery, id, e), "conflict");

    for (const actor of [sam, jordan]) {
      await expectAppError(getRfqView(actor, id), "not_found");
      await expectAppError(listRfqs(actor, pkg), "not_found");
      await expectAppError(createRfq(actor, pkg, CASCADE), "not_found");
      await expectAppError(saveRfqDraft(actor, id, e, draftInput(view)), "not_found");
      await expectAppError(finaliseRfq(actor, id, e), "not_found");
      await expectAppError(attestSent(actor, id, e, { sentAt: new Date(), confirmed: true }), "not_found");
      await expectAppError(startRfqRevision(actor, id), "not_found");
      await expectAppError(takeRfqOutput(actor, id, 1, "download"), "not_found");
    }
    await expectAppError(getRfqView(avery, unknownId()), "not_found");
  });
});

describe("finalise and mark sent", () => {
  it("freezes the exact wording, and marking sent twice records one attestation", async () => {
    const pkg = await reviewedPackage();
    const { id } = await createRfq(avery, pkg, CASCADE);
    const preview = (await getRfqView(avery, id)).previewText!;
    await finaliseRfq(avery, id, await exp(id));
    const final = await getRfqView(avery, id);
    expect(final.output).toMatchObject({ text: preview, recipientName: "Priya Nair", recipientEmail: "priya.nair@cascade-rebar.example" });
    expect((await takeRfqOutput(avery, id, 1, "download")).text).toBe(preview);
    // Finalised wording cannot be edited in place, and its recipient cannot be archived from under it.
    await expectAppError(saveRfqDraft(avery, id, await exp(id), draftInput(final)), "conflict");
    await expectAppError(setContactArchived(avery, PRIYA, true), "conflict");
    // Editing the contact does not change wording already fixed.
    await saveContact(avery, CASCADE, PRIYA, { name: "Priya N.", email: "priya.nair@cascade-rebar.example" });
    expect((await getRfqView(avery, id)).output!.text).toBe(preview);
    await saveContact(avery, CASCADE, PRIYA, { name: "Priya Nair", email: "priya.nair@cascade-rebar.example", phone: "555-0101", roleTitle: "Inside sales" });

    await reopenRfq(avery, id, await exp(id));
    expect((await getRfqView(avery, id)).output).toBeNull();
    await finaliseRfq(avery, id, await exp(id));

    const e = await exp(id);
    const sentAt = new Date();
    await expect(attestSent(avery, id, e, { sentAt, confirmed: false })).rejects.toMatchObject({ fieldErrors: { confirmed: expect.any(String) } });
    await expect(attestSent(avery, id, e, { sentAt: new Date(Date.now() + 3_600_000), confirmed: true })).rejects.toMatchObject({ fieldErrors: { sentAt: expect.any(String) } });
    expect(await attestSent(avery, id, e, { sentAt, confirmed: true })).toEqual({ revisionNo: 1, alreadyRecorded: false });
    expect(await attestSent(avery, id, e, { sentAt: new Date(), confirmed: true })).toEqual({ revisionNo: 1, alreadyRecorded: true });

    const sent = await getRfqView(avery, id);
    expect(sent.revision.status).toBe("marked_sent");
    expect(sent.attestation).toMatchObject({ attestedByName: "Avery Chen", recipientEmail: "priya.nair@cascade-rebar.example" });
    expect(sent.attestation!.statedSentAt.getTime()).toBe(sentAt.getTime());
    const db = getPool();
    const { rows } = await db.query(`select count(*)::int as n from rfq_sent_attestations where rfq_revision_id = $1`, [sent.revision.id]);
    expect(rows[0].n).toBe(1);
    const audit = await db.query(`select count(*)::int as n from audit_events where entity_id = $1 and event_type = 'rfq.marked_sent'`, [sent.revision.id]);
    expect(audit.rows[0].n).toBe(1);

    // Locked in the service and in the database.
    await expectAppError(saveRfqDraft(avery, id, await exp(id), draftInput(sent)), "conflict");
    await expectAppError(reopenRfq(avery, id, await exp(id)), "conflict");
    await expect(db.query(`update rfq_revisions set buyer_note = 'x' where id = $1`, [sent.revision.id])).rejects.toThrow(/immutable/);
    await expect(db.query(`update rfq_revisions set output_text = 'x' where id = $1`, [sent.revision.id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from rfq_lines where rfq_revision_id = $1`, [sent.revision.id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from rfq_sent_attestations where rfq_revision_id = $1`, [sent.revision.id])).rejects.toThrow();
    expect((await listRfqs(avery, pkg))[0]).toMatchObject({ status: "marked_sent", sent: { revisionNo: 1, recipientName: "Priya Nair" } });
  });

  it("a change after sending is a new revision; the sent one stays frozen until the new one is sent", async () => {
    const pkg = await reviewedPackage();
    const id = await sentRfq(pkg);
    const rev1 = await getRfqView(avery, id);

    expect(await startRfqRevision(avery, id)).toEqual({ revisionNo: 2 });
    await expectAppError(startRfqRevision(avery, id), "conflict");
    const draft = await getRfqView(avery, id);
    expect(draft.revision).toMatchObject({ revisionNo: 2, status: "draft", contactId: PRIYA });
    expect(draft.reference).toBe(rev1.reference);
    // A page from revision 1 cannot act on revision 2.
    await expectAppError(saveRfqDraft(avery, id, { revisionNo: 1, version: draft.revision.lockVersion }, draftInput(draft)), "conflict");
    await saveRfqDraft(avery, id, await exp(id), draftInput(draft, { needBy: "2027-03-10", lineIds: [draft.lines[0]!.takeoffLineId] }));

    const still = await getRfqView(avery, id, 1);
    expect(still.revision.status).toBe("marked_sent");
    expect(still.output!.text).toBe(rev1.output!.text);
    expect(still.lines.filter((l) => l.included)).toHaveLength(4);
    expect((await listRfqs(avery, pkg))[0]).toMatchObject({ status: "draft", revisionNo: 2, sent: { revisionNo: 1 } });

    await finaliseRfq(avery, id, await exp(id));
    await attestSent(avery, id, await exp(id), { sentAt: new Date(), confirmed: true });
    const views = [await getRfqView(avery, id, 1), await getRfqView(avery, id, 2)];
    expect(views.map((v) => v.revision.status)).toEqual(["superseded", "marked_sent"]);
    expect(views[0]!.output!.text).toBe(rev1.output!.text);
    expect(views[0]!.attestation).not.toBeNull();
    expect(views[1]!.output!.text).toContain(`${rev1.reference} rev 2`);
    expect(views[1]!.output!.text).toContain("10 Mar 2027");
    // Repeating the old attestation is still a no-op.
    expect(await attestSent(avery, id, { revisionNo: 1, version: 1 }, { sentAt: new Date(), confirmed: true })).toMatchObject({ alreadyRecorded: true });
    expect((await getRfqView(avery, id, 2)).revision.status).toBe("marked_sent");
  });

  it("a new package scope leaves sent RFQs intact and carries lines forward into a new RFQ revision", async () => {
    const pkg = await reviewedPackage();
    const sentId = await sentRfq(pkg, CASCADE);
    const draftRfq = await createRfq(avery, pkg, IRONLINE);
    const before = await getRfqView(avery, sentId);

    // Ironline is asked for a later date than the package default; that is specific to them.
    const own = await getRfqView(avery, draftRfq.id);
    await saveRfqDraft(avery, draftRfq.id, await exp(draftRfq.id), draftInput(own, { needBy: "2027-04-01" }));

    await startRevision(avery, pkg);
    let scope = await getPackageView(avery, pkg);
    await savePackage(avery, pkg, scope.revision.lockVersion, {
      name: "Concrete accessories",
      currency: "USD",
      needBy: "2027-02-15",
      deliveryBasis: "delivered_to_site",
      deliveryLocation: "Gate 5, 410 Riverside Dr",
    });
    scope = await getPackageView(avery, pkg);
    await setLineSelected(avery, pkg, scope.revision.lockVersion, scope.lines[0]!.id, false);
    await reviewScope(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, { okToSource: true });

    const after = await getRfqView(avery, sentId);
    expect(after.output!.text).toBe(before.output!.text);
    expect(after.revision).toMatchObject({ status: "marked_sent", packageRevisionNo: 1 });
    expect(after.latestReviewedPackageRevisionNo).toBe(2);

    // The unsent draft can be moved onto the new scope: the removed line drops out.
    await updateRfqScope(avery, draftRfq.id, await exp(draftRfq.id));
    const moved = await getRfqView(avery, draftRfq.id);
    expect(moved.revision.packageRevisionNo).toBe(2);
    // Terms left as the package had them follow the new scope; the supplier-specific date stays.
    expect(moved.revision).toMatchObject({ deliveryLocation: "Gate 5, 410 Riverside Dr", needBy: "2027-04-01" });
    expect(moved.lines.map((l) => [l.position, l.included])).toEqual([[2, true], [3, true], [5, true]]);

    // A new revision of the sent RFQ is built on the new scope too.
    await startRfqRevision(avery, sentId);
    const rev2 = await getRfqView(avery, sentId);
    expect(rev2.revision).toMatchObject({ packageRevisionNo: 2, deliveryLocation: "Gate 5, 410 Riverside Dr", needBy: "2027-02-15" });
    expect(rev2.lines.filter((l) => l.included).map((l) => l.position)).toEqual([2, 3, 5]);
    expect(rev2.previewText).not.toContain("Rebar #5");
    expect((await getRfqView(avery, sentId, 1)).lines.filter((l) => l.included)).toHaveLength(4);
  });
});
