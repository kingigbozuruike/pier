import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getArtifact } from "../../src/server/artifacts/service";
import { closePool, getPool } from "../../src/server/db/pool";
import { applyMapping, createPackage, getImport, getPackageView, reviewScope, savePackage, uploadTakeoff } from "../../src/server/packages/service";
import {
  getQuoteView,
  getReplyState,
  recordReply,
  reopenQuote,
  replaceEvidence,
  reviewQuote,
  saveQuoteRevision,
  submitQuoteForReview,
} from "../../src/server/quotes/service";
import { attestSent, createRfq, finaliseRfq, getRfqView, startRfqRevision } from "../../src/server/rfqs/service";
import { suggestMapping } from "../../src/server/takeoff/lines";
import { PROJECT_A, avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

afterAll(closePool);

const CASCADE = "00000000-0000-4000-d000-000000000001";
const pdf = (body: string) => Buffer.from(`%PDF-1.4\n% synthetic quote\n${body}\n%%EOF\n`);

let store: Awaited<ReturnType<typeof tempStore>>;
beforeAll(async () => {
  store = await tempStore();
});

/** A sent RFQ for the four in-scope fixture lines: rebar 1200 LF, anchor bolts 48 EA twice, release agent 12.5 GAL. */
async function sentRfq(send = true) {
  const { id: pkg } = await createPackage(avery, PROJECT_A, { name: "Concrete accessories" });
  const upload = await uploadTakeoff(store, avery, pkg, { filename: "takeoff.csv", bytes: readFileSync("tests/fixtures/takeoff-synthetic.csv") });
  const imp = await getImport(avery, upload.importId);
  await applyMapping(avery, upload.importId, imp.draftLockVersion!, suggestMapping(imp.header));
  await savePackage(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, {
    name: "Concrete accessories",
    currency: "USD",
    needBy: "2027-02-15",
    deliveryBasis: "supplier_pickup",
  });
  await reviewScope(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, { okToSource: true });
  const { id } = await createRfq(avery, pkg, CASCADE);
  if (send) await markSent(id);
  return id;
}
async function markSent(rfqId: string) {
  const exp = async () => {
    const { revision } = await getRfqView(avery, rfqId);
    return { revisionNo: revision.revisionNo, version: revision.lockVersion };
  };
  await finaliseRfq(avery, rfqId, await exp());
  await attestSent(avery, rfqId, await exp(), { sentAt: new Date(), confirmed: true });
}
const received = (evidence: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  status: "received",
  repliedAt: new Date(),
  evidence,
  ...extra,
});
const version = async (quoteId: string) => (await getQuoteView(avery, quoteId)).lockVersion;

/** A complete, clean quote for all four requested lines. */
function fullQuote(requested: { id: string }[], patch: Record<string, unknown> = {}) {
  const line = (i: number, description: string, quantity: string, unit: string, unitPrice: string, more: Record<string, unknown> = {}) => ({
    description,
    quantity,
    unit,
    unitPrice,
    matchStatus: "matched",
    rfqLineId: requested[i]!.id,
    sourceRef: `page 1, row ${i + 1}`,
    ...more,
  });
  return {
    supplierQuoteRef: "Q-2291",
    quoteDate: "2026-12-10",
    validUntil: "2099-01-31",
    currency: "USD",
    taxBasis: "exclusive",
    freightStatus: "known",
    freightAmount: "150",
    taxStatus: "known",
    taxAmount: "96.2",
    feesStatus: "not_applicable",
    discountStatus: "known",
    discountAmount: "0",
    leadTimeDays: "14",
    leadTimeTrigger: "after_order",
    leadTimeSource: "page 1, terms",
    lines: [
      line(0, "#5 rebar gr 60", "1200", "LF", "0.875"),
      line(1, "Anchor bolt 3/4x12", "48", "EA", "4.1"),
      line(2, "Anchor bolt 3/4x12", "48", "EA", "4.1"),
      line(3, "Form release, low VOC", "12.5", "GAL", "18.335"),
    ],
    ...patch,
  };
}

describe("replies", () => {
  it("need a sent RFQ and are recorded against the revision that was sent", async () => {
    const unsent = await sentRfq(false);
    await expectAppError(recordReply(store, avery, unsent, { status: "declined", repliedAt: new Date() }), "conflict");

    const rfq = await sentRfq();
    expect(await getReplyState(avery, rfq)).toMatchObject({ status: "awaiting", sentRevisionNo: 1, replies: [], quotes: [] });
    await expect(recordReply(store, avery, rfq, { status: "maybe", repliedAt: new Date() })).rejects.toMatchObject({ fieldErrors: { status: expect.any(String) } });
    await expect(recordReply(store, avery, rfq, { status: "no_bid", repliedAt: new Date(Date.now() + 3_600_000) })).rejects.toMatchObject({ fieldErrors: { repliedAt: expect.any(String) } });

    // A reply dated before the current revision was sent cannot be a reply to it.
    await expect(recordReply(store, avery, rfq, { status: "no_bid", repliedAt: new Date(Date.now() - 86_400_000) })).rejects.toMatchObject({ fieldErrors: { repliedAt: expect.stringMatching(/Revision 1 was marked sent/) } });

    const { quoteId } = await recordReply(store, avery, rfq, { status: "no_bid", repliedAt: new Date(), note: "Does not carry rebar." });
    expect(quoteId).toBeNull();
    const state = await getReplyState(avery, rfq);
    expect(state).toMatchObject({ status: "no_bid", quotes: [] });
    expect(state.replies[0]).toMatchObject({ status: "no_bid", note: "Does not carry rebar.", recordedByName: "Avery Chen", rfqRevisionNo: 1 });
    // Replies are an append-only record.
    await expect(getPool().query(`update rfq_replies set note = 'x' where id = $1`, [state.replies[0]!.id])).rejects.toThrow();

    for (const actor of [sam, jordan]) {
      await expectAppError(getReplyState(actor, rfq), "not_found");
      await expectAppError(recordReply(store, actor, rfq, { status: "declined", repliedAt: new Date() }), "not_found");
    }
  });

  it("a received quote needs evidence, and a failed capture records nothing", async () => {
    const rfq = await sentRfq();
    const bad: [Record<string, unknown>, string][] = [
      [{}, "sourceKind"],
      [{ sourceKind: "artifact" }, "file"],
      [{ sourceKind: "artifact", file: { filename: "quote.pdf", bytes: Buffer.from("<html><script>alert(1)</script>") } }, "file"],
      [{ sourceKind: "artifact", file: { filename: "quote.png", bytes: pdf("x") } }, "file"],
      [{ sourceKind: "pasted_excerpt", pastedExcerpt: "   " }, "pastedExcerpt"],
      [{ sourceKind: "pasted_excerpt", pastedExcerpt: "x".repeat(20001) }, "pastedExcerpt"],
      [{ sourceKind: "human_entry" }, "sourceRef"],
    ];
    for (const [evidence, field] of bad) {
      await expect(recordReply(store, avery, rfq, received(evidence))).rejects.toMatchObject({ code: "validation", fieldErrors: { [field]: expect.any(String) } });
    }
    expect(await getReplyState(avery, rfq)).toMatchObject({ status: "awaiting", replies: [], quotes: [] });

    const bytes = pdf("Q-2291");
    const { quoteId } = await recordReply(store, avery, rfq, received({ sourceKind: "artifact", file: { filename: "Q-2291.pdf", bytes }, sourceRef: "Email from Priya, 10 Dec" }));
    const view = await getQuoteView(avery, quoteId!);
    expect(view).toMatchObject({ revisionNo: 1, status: "captured", isActive: false, enteredByName: "Avery Chen", rfq: { revisionNo: 1 } });
    expect(view.source).toMatchObject({ kind: "artifact", sourceRef: "Email from Priya, 10 Dec", artifact: { filename: "Q-2291.pdf" } });
    // The original is kept byte for byte and is only readable by project members.
    expect((await getArtifact(store, avery, view.source.artifact!.id)).bytes.equals(bytes)).toBe(true);
    await expectAppError(getArtifact(store, sam, view.source.artifact!.id), "not_found");
    await expectAppError(getArtifact(store, jordan, view.source.artifact!.id), "not_found");
    expect(view.requested.map((r) => [r.quantity, r.unit])).toEqual([["1200", "LF"], ["48", "EA"], ["48", "EA"], ["12.5", "GAL"]]);
    expect(view.blockers).toEqual(["Enter at least one quoted line.", "Choose the currency the quote is in."]);

    // One open quote at a time; the wrong file can be swapped while it is still being entered.
    await expectAppError(recordReply(store, avery, rfq, received({ sourceKind: "human_entry", sourceRef: "Call" })), "conflict");
    await replaceEvidence(store, avery, quoteId!, await version(quoteId!), { sourceKind: "pasted_excerpt", pastedExcerpt: "Rebar 1200 LF @ 0.875\r\nTotal 1050.00\u0000" });
    expect((await getQuoteView(avery, quoteId!)).source).toMatchObject({ kind: "pasted_excerpt", pastedExcerpt: "Rebar 1200 LF @ 0.875\nTotal 1050.00", artifact: null });
  });
});

describe("quote entry", () => {
  it("rejects malformed values and keeps exact decimals", async () => {
    const rfq = await sentRfq();
    const { quoteId } = await recordReply(store, avery, rfq, received({ sourceKind: "human_entry", sourceRef: "Phone call with Priya Nair" }));
    const id = quoteId!;
    const { requested } = await getQuoteView(avery, id);
    const good = fullQuote(requested);
    const cases: [Record<string, unknown>, string][] = [
      [{ currency: "BTC" }, "currency"],
      [{ validUntil: "2026-02-31" }, "validUntil"],
      [{ quoteDate: "2026-12-10", validUntil: "2026-12-01" }, "validUntil"],
      [{ freightStatus: "known", freightAmount: "" }, "freightAmount"],
      [{ freightStatus: "unknown", freightAmount: "0" }, "freightAmount"],
      [{ taxAmount: "-5" }, "taxAmount"],
      [{ quotedTotal: "1,050.00" }, "quotedTotal"],
      [{ leadTimeDays: "2 weeks" }, "leadTimeDays"],
      [{ lines: [{ ...good.lines[0], unitPrice: "0.8750001" }] }, "lines.0.unitPrice"],
      [{ lines: [{ ...good.lines[0], unitPrice: "1e3" }] }, "lines.0.unitPrice"],
      [{ lines: [{ ...good.lines[0], quantity: "0" }] }, "lines.0.quantity"],
      [{ lines: [{ ...good.lines[0], description: " " }] }, "lines.0.description"],
      [{ lines: [{ ...good.lines[0], rfqLineId: unknownId() }] }, "lines.0.rfqLineId"],
      [{ lines: [{ ...good.lines[0], conversionFactor: "10" }] }, "lines.0.conversionEvidence"],
      [{ lines: [{ ...good.lines[0], substitution: "approved" }] }, "lines.0.substitutionDecidedBy"],
    ];
    for (const [patch, field] of cases) {
      await expect(saveQuoteRevision(avery, id, await version(id), { ...good, ...patch })).rejects.toMatchObject({ code: "validation", fieldErrors: { [field]: expect.any(String) } });
    }
    expect((await getQuoteView(avery, id)).lines).toEqual([]);

    const v = await version(id);
    await saveQuoteRevision(avery, id, v, good);
    await expectAppError(saveQuoteRevision(avery, id, v, good), "conflict");
    const view = await getQuoteView(avery, id);
    expect(view.lines.map((l) => [l.quantity, l.unitPrice, l.computedLineTotal])).toEqual([
      ["1200", "0.875", "1050.00"],
      ["48", "4.1", "196.80"],
      ["48", "4.1", "196.80"],
      ["12.5", "18.335", "229.19"], // 229.1875 rounds half-up once
    ]);
    expect(view.totals).toEqual({ lines: "1672.79", computed: "1918.99", unknownAdjustments: [] });
    expect(view).toMatchObject({ blockers: [], discrepancies: [], warnings: [] });
    expect(view.header).toMatchObject({ supplierQuoteRef: "Q-2291", leadTimeDays: 14, leadTimeTrigger: "after_order" });
    expect(view.header.adjustments).toEqual({
      freight: { status: "known", amount: "150" },
      tax: { status: "known", amount: "96.2" },
      fees: { status: "not_applicable", amount: null },
      discount: { status: "known", amount: "0" },
    });

    // Tax that the prices already include is not added a second time.
    await saveQuoteRevision(avery, id, await version(id), { ...good, taxBasis: "inclusive", quotedTotal: "1822.79" });
    const inclusive = await getQuoteView(avery, id);
    expect(inclusive.totals.computed).toBe("1822.79");
    expect(inclusive.discrepancies).toEqual([]);

    for (const actor of [sam, jordan]) {
      await expectAppError(getQuoteView(actor, id), "not_found");
      await expectAppError(saveQuoteRevision(actor, id, await version(id), good), "not_found");
      await expectAppError(submitQuoteForReview(actor, id, await version(id)), "not_found");
      await expectAppError(reviewQuote(actor, id, await version(id), { confirmed: true, discrepanciesAcknowledged: true }), "not_found");
    }
  });

  it("keeps unknown fees unknown, and unmatched or unclear lines visible but flagged", async () => {
    const rfq = await sentRfq();
    const { quoteId } = await recordReply(store, avery, rfq, received({ sourceKind: "pasted_excerpt", pastedExcerpt: "Quote Q-77" }));
    const id = quoteId!;
    const { requested } = await getQuoteView(avery, id);
    const base = fullQuote(requested);
    await saveQuoteRevision(avery, id, await version(id), {
      ...base,
      currency: "CAD",
      quoteDate: "2025-12-10",
      validUntil: "2026-01-01",
      freightStatus: "unknown",
      freightAmount: "",
      leadTimeTrigger: "unknown",
      quotedTotal: "2000",
      lines: [
        { ...base.lines[0], quantity: "1000", quotedLineTotal: "880" },
        { ...base.lines[1], quantity: "5", unit: "BOX" }, // different unit, no conversion yet
        { description: "Delivery pallet deposit", quantity: "2", unit: "EA", unitPrice: "25", matchStatus: "unmatched" },
        { description: "Bolt kit, assorted", quantity: "1", unit: "LOT", unitPrice: "400", matchStatus: "ambiguous", rfqLineId: requested[2]!.id },
        { description: "Epoxy-coated rebar #5", quantity: "1200", unit: "LF", unitPrice: "1.1", matchStatus: "matched", rfqLineId: requested[0]!.id, isAlternate: true, alternateNote: "Offered as an upgrade", substitution: "pending" },
        { description: "Release agent", quantity: "12.5", unit: "gal", unitPrice: "18" },
      ],
    });
    let view = await getQuoteView(avery, id);
    expect(view.lines).toHaveLength(6);
    expect(view.blockers).toEqual([
      "Line 2: quoted per BOX but requested per EA. Enter the conversion and where it comes from, or mark the line unclear.",
      "Line 6: say whether it answers a requested line, was not requested, or is unclear.",
    ]);
    expect(view.totals).toMatchObject({ computed: null, unknownAdjustments: ["freight"] });
    expect(view.discrepancies).toEqual(["Line 1: the quote states 880, but 1000 × 0.875 is 875.00."]);
    const warnings = view.warnings.join("\n");
    for (const part of [
      "Line 1 covers 1000 LF of the 1200 LF requested on line 1.",
      "Line 3 is not matched to a requested line. It stays visible but out of comparable totals.",
      "Line 4 is unclear.",
      "Line 5 is a substitution that has not been decided.",
      "has no matched quote line.",
      "The quote is in CAD but the package is in USD.",
      "Not stated: freight. Unknown amounts are not treated as zero",
      "The quote expired on 2026-01-01.",
      "The lead time has no stated starting point",
    ]) {
      expect(warnings).toContain(part);
    }
    await expect(submitQuoteForReview(avery, id, await version(id))).rejects.toMatchObject({ code: "validation" });

    // A box of 10 with the conversion evidenced covers 50 of 48 requested; lower-case "gal" is the same unit.
    await saveQuoteRevision(avery, id, await version(id), {
      ...base,
      lines: [
        base.lines[0],
        { ...base.lines[1], quantity: "5", unit: "BOX", unitPrice: "41", conversionFactor: "10", conversionEvidence: "Quote page 1: box of 10" },
        { ...base.lines[2], substitution: "approved", substitutionDecidedBy: "R. Alvarez, structural engineer", substitutionNote: "F1554 Gr 55 accepted" },
        { ...base.lines[3], unit: "gal" },
      ],
    });
    view = await getQuoteView(avery, id);
    expect(view.blockers).toEqual([]);
    expect(view.warnings).toEqual(["Line 2 covers 50 EA of the 48 EA requested on line 2."]);
    expect(view.lines[1]!.match).toMatchObject({ conversionFactor: "10", conversionEvidence: "Quote page 1: box of 10" });
    expect(view.lines[2]!.match).toMatchObject({ substitution: "approved", substitutionDecidedBy: "R. Alvarez, structural engineer" });
  });
});

describe("quote review", () => {
  it("moves captured to needs review to reviewed, and only review makes a quote active", async () => {
    const rfq = await sentRfq();
    const { quoteId } = await recordReply(store, avery, rfq, received({ sourceKind: "artifact", file: { filename: "q1.pdf", bytes: pdf("one") } }));
    const id = quoteId!;
    const { requested } = await getQuoteView(avery, id);
    await saveQuoteRevision(avery, id, await version(id), fullQuote(requested, { quotedTotal: "1900" }));
    expect(await getQuoteView(avery, id)).toMatchObject({ status: "captured", isActive: false });
    await expectAppError(reviewQuote(avery, id, await version(id), { confirmed: true, discrepanciesAcknowledged: true }), "conflict");

    await submitQuoteForReview(avery, id, await version(id));
    expect(await getQuoteView(avery, id)).toMatchObject({ status: "needs_review", isActive: false });
    await expectAppError(saveQuoteRevision(avery, id, await version(id), fullQuote(requested)), "conflict");
    await reopenQuote(avery, id, await version(id));
    await saveQuoteRevision(avery, id, await version(id), fullQuote(requested, { quotedTotal: "1900" }));
    await submitQuoteForReview(avery, id, await version(id));

    const v = await version(id);
    await expect(reviewQuote(avery, id, v, { confirmed: false, discrepanciesAcknowledged: true })).rejects.toMatchObject({ fieldErrors: { confirmed: expect.any(String) } });
    // The stated total differs from the computed one: the reviewer must see it, and neither figure is replaced.
    expect((await getQuoteView(avery, id)).discrepancies).toEqual(["The quote states a total of 1900, but its lines and stated adjustments add up to 1918.99."]);
    await expect(reviewQuote(avery, id, v, { confirmed: true, discrepanciesAcknowledged: false })).rejects.toMatchObject({ fieldErrors: { discrepanciesAcknowledged: expect.any(String) } });
    await reviewQuote(avery, id, v, { confirmed: true, discrepanciesAcknowledged: true });
    await expectAppError(reviewQuote(avery, id, v, { confirmed: true, discrepanciesAcknowledged: true }), "conflict");

    const reviewed = await getQuoteView(avery, id);
    expect(reviewed).toMatchObject({ status: "reviewed", isActive: true, reviewedByName: "Avery Chen" });
    expect(reviewed.header.quotedTotal).toBe("1900");
    expect(reviewed.totals.computed).toBe("1918.99");

    const db = getPool();
    await expectAppError(saveQuoteRevision(avery, id, await version(id), fullQuote(requested)), "conflict");
    await expectAppError(replaceEvidence(store, avery, id, await version(id), { sourceKind: "human_entry", sourceRef: "x" }), "conflict");
    await expect(db.query(`update quote_revisions set quoted_total = 1 where id = $1`, [id])).rejects.toThrow(/immutable/);
    await expect(db.query(`update quote_lines set unit_price = 0 where quote_revision_id = $1`, [id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from quote_line_matches where quote_line_id in (select id from quote_lines where quote_revision_id = $1)`, [id])).rejects.toThrow(/immutable/);
    await expect(db.query(`delete from quote_revisions where id = $1`, [id])).rejects.toThrow();
    const audit = await db.query(`select metadata from audit_events where entity_id = $1 and event_type = 'quote.reviewed'`, [id]);
    expect(audit.rows).toEqual([{ metadata: { rfqId: rfq, revisionNo: 1, supersededRevisionNo: null, discrepanciesAcknowledged: 1 } }]);
  });

  it("a replacement supersedes the active quote only when it is reviewed, and a duplicate upload changes nothing", async () => {
    const rfq = await sentRfq();
    const first = pdf("first");
    const one = (await recordReply(store, avery, rfq, received({ sourceKind: "artifact", file: { filename: "q1.pdf", bytes: first } }))).quoteId!;
    const { requested } = await getQuoteView(avery, one);
    await saveQuoteRevision(avery, one, await version(one), fullQuote(requested));
    await submitQuoteForReview(avery, one, await version(one));
    await reviewQuote(avery, one, await version(one), { confirmed: true, discrepanciesAcknowledged: false });
    const before = await getQuoteView(avery, one);

    // The same file again is refused, with no new reply and no change to the active quote.
    await expect(recordReply(store, avery, rfq, received({ sourceKind: "artifact", file: { filename: "copy.pdf", bytes: first } }))).rejects.toMatchObject({
      fieldErrors: { file: expect.stringMatching(/already the evidence for quote revision 1/) },
    });
    let state = await getReplyState(avery, rfq);
    expect(state.replies).toHaveLength(1);
    expect(state.quotes.map((q) => [q.revisionNo, q.status, q.isActive])).toEqual([[1, "reviewed", true]]);

    // A revised quote starts from the previous values and is not active while it is entered or awaiting review.
    const two = (await recordReply(store, avery, rfq, received({ sourceKind: "artifact", file: { filename: "q2.pdf", bytes: pdf("second") } }, { copyPrevious: true }))).quoteId!;
    const draft = await getQuoteView(avery, two);
    expect(draft).toMatchObject({ revisionNo: 2, status: "captured", isActive: false });
    expect(draft.lines.map((l) => [l.description, l.unitPrice, l.match?.rfqLineId])).toEqual(before.lines.map((l) => [l.description, l.unitPrice, l.match?.rfqLineId]));
    expect(draft.header).toEqual(before.header);
    await saveQuoteRevision(avery, two, await version(two), fullQuote(requested, { supplierQuoteRef: "Q-2291-R1", lines: fullQuote(requested).lines.map((l, i) => (i === 0 ? { ...l, unitPrice: "0.85" } : l)) }));
    await submitQuoteForReview(avery, two, await version(two));
    state = await getReplyState(avery, rfq);
    expect(state.quotes.map((q) => [q.revisionNo, q.status, q.isActive])).toEqual([[2, "needs_review", false], [1, "reviewed", true]]);

    await reviewQuote(avery, two, await version(two), { confirmed: true, discrepanciesAcknowledged: false });
    state = await getReplyState(avery, rfq);
    expect(state.quotes.map((q) => [q.revisionNo, q.status, q.isActive])).toEqual([[2, "reviewed", true], [1, "superseded", false]]);
    // The superseded revision keeps every value it was reviewed with.
    const after = await getQuoteView(avery, one);
    expect(after.lines).toEqual(before.lines);
    expect(after.header).toEqual(before.header);
    expect(after.totals).toEqual(before.totals);
    expect((await getQuoteView(avery, two)).lines[0]).toMatchObject({ unitPrice: "0.85", computedLineTotal: "1020.00" });
    await expect(getPool().query(`update quote_revisions set status = 'reviewed', is_active = true where id = $1`, [one])).rejects.toThrow();
  });

  it("a quote stays tied to the RFQ revision it answered", async () => {
    const rfq = await sentRfq();
    const one = (await recordReply(store, avery, rfq, received({ sourceKind: "human_entry", sourceRef: "Call" }))).quoteId!;
    const { requested } = await getQuoteView(avery, one);
    await saveQuoteRevision(avery, one, await version(one), fullQuote(requested));
    await submitQuoteForReview(avery, one, await version(one));
    await reviewQuote(avery, one, await version(one), { confirmed: true, discrepanciesAcknowledged: false });

    await startRfqRevision(avery, rfq);
    await markSent(rfq);
    const two = (await recordReply(store, avery, rfq, received({ sourceKind: "human_entry", sourceRef: "Call 2" }, { copyPrevious: true }))).quoteId!;
    const view = await getQuoteView(avery, two);
    expect(view.rfq.revisionNo).toBe(2);
    expect(await getQuoteView(avery, one)).toMatchObject({ rfq: { revisionNo: 1 }, answersSupersededRevision: true });
    // Lines carry over, but matches to the old RFQ revision's lines do not.
    expect(view.lines).toHaveLength(4);
    expect(view.lines.every((l) => l.match === null)).toBe(true);
    await expect(saveQuoteRevision(avery, two, await version(two), fullQuote(requested))).rejects.toMatchObject({ fieldErrors: { "lines.0.rfqLineId": expect.any(String) } });
  });
});
