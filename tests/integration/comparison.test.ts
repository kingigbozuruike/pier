import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { csvCell, downloadReviewedSnapshot, getSnapshot, previewComparison, renderSnapshotCsv, reviewRecommendation } from "../../src/server/comparison/service";
import { COMPARATOR_VERSION } from "../../src/server/comparison/comparator";
import { solveSourcingPlan } from "../../src/server/comparison/sourcing-plan";
import * as comparisonWorker from "../../src/server/comparison/worker";
import { closePool, getPool } from "../../src/server/db/pool";
import { startRevision, applyMapping, createPackage, getImport, getPackageView, reviewScope, savePackage, uploadTakeoff } from "../../src/server/packages/service";
import { getQuoteView, recordReply, reviewQuote, saveQuoteRevision, submitQuoteForReview } from "../../src/server/quotes/service";
import { attestSent, createRfq, finaliseRfq, getRfqView, saveRfqDraft } from "../../src/server/rfqs/service";
import { suggestMapping } from "../../src/server/takeoff/lines";
import { PROJECT_A, avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

afterAll(closePool);

const SUPPLIERS = {
  cascade: "00000000-0000-4000-d000-000000000001",
  ironline: "00000000-0000-4000-d000-000000000002",
  summit: "00000000-0000-4000-d000-000000000003",
};
let store: Awaited<ReturnType<typeof tempStore>>;
beforeAll(async () => {
  store = await tempStore();
});

async function reviewedPackage(needBy: string | null = "2027-02-15") {
  const { id: pkg } = await createPackage(avery, PROJECT_A, { name: "Concrete accessories" });
  const upload = await uploadTakeoff(store, avery, pkg, { filename: "takeoff.csv", bytes: readFileSync("tests/fixtures/takeoff-synthetic.csv") });
  const imp = await getImport(avery, upload.importId);
  await applyMapping(avery, upload.importId, imp.draftLockVersion!, suggestMapping(imp.header));
  await savePackage(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, { name: "Concrete accessories", currency: "USD", needBy, deliveryBasis: "supplier_pickup" });
  await reviewScope(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, { okToSource: true });
  return pkg;
}
async function sentRfq(pkg: string, supplierId: string, positions?: number[]) {
  const { id } = await createRfq(avery, pkg, supplierId);
  const exp = async () => {
    const { revision } = await getRfqView(avery, id);
    return { revisionNo: revision.revisionNo, version: revision.lockVersion };
  };
  if (positions) {
    const { revision, lines } = await getRfqView(avery, id);
    await saveRfqDraft(avery, id, await exp(), {
      ...revision, needBy: "2099-02-15", lineIds: lines.filter((line) => positions.includes(line.position)).map((line) => line.takeoffLineId),
    });
  }
  await finaliseRfq(avery, id, await exp());
  await attestSent(avery, id, await exp(), { sentAt: new Date(), confirmed: true });
  return id;
}
/** Records, enters and reviews a complete quote. Unit prices are for rebar, both bolt lines, and release agent. */
async function reviewedQuote(rfq: string, prices: [string, string, string], patch: Record<string, unknown> = {}, sourceRef = "Synthetic phone quote") {
  const { quoteId } = await recordReply(store, avery, rfq, { status: "received", repliedAt: new Date(), evidence: { sourceKind: "human_entry", sourceRef } });
  const id = quoteId!;
  const version = async () => (await getQuoteView(avery, id)).lockVersion;
  const { requested } = await getQuoteView(avery, id);
  const lines = requested.map(({ id, quantity, unit }, i) => {
    const unitPrice = unit === "LF" ? prices[0] : unit === "EA" ? prices[1] : prices[2];
    return { description: `Line ${i + 1}`, quantity, unit, unitPrice, matchStatus: "matched", rfqLineId: id, sourceRef: `row ${i + 1}` };
  });
  await saveQuoteRevision(avery, id, await version(), {
    currency: "USD",
    validUntil: "2099-01-31",
    taxBasis: "exclusive",
    freightStatus: "known",
    freightAmount: "150",
    taxStatus: "not_applicable",
    feesStatus: "not_applicable",
    discountStatus: "not_applicable",
    leadTimeDays: "14",
    leadTimeTrigger: "after_order",
    leadTimeSource: "terms",
    lines,
    ...patch,
  });
  await submitQuoteForReview(avery, id, await version());
  await reviewQuote(avery, id, await version(), { confirmed: true, discrepanciesAcknowledged: true });
  return id;
}

describe("golden path: one package, three RFQs, three quotes, reviewed export", () => {
  it("compares, records a decision, exports pinned values, and goes stale without changing", async () => {
    const pkg = await reviewedPackage();
    expect((await previewComparison(avery, pkg)).comparison!.result.summary.kind).toBe("none_comparable");

    const cascade = await sentRfq(pkg, SUPPLIERS.cascade);
    const ironline = await sentRfq(pkg, SUPPLIERS.ironline);
    const summit = await sentRfq(pkg, SUPPLIERS.summit);
    await createRfq(avery, pkg, SUPPLIERS.cascade).catch(() => undefined); // one RFQ per supplier
    // Cascade: 1050.00 + 196.80 x2 + 225.00 + 150 freight = 1818.60, 14 days.
    const cascadeQuote = await reviewedQuote(cascade, ["0.875", "4.1", "18"]);
    // Ironline: cheaper lines, 1020.00 + 192.00 x2 + 212.50 + 150 = 1766.50, 14 days.
    await reviewedQuote(ironline, ["0.85", "4", "17"]);
    // Summit: cheapest on paper, but freight is not stated, so it is not ranked.
    await reviewedQuote(summit, ["0.5", "1", "1"], { freightStatus: "unknown", freightAmount: "" });

    const solve = vi.spyOn(comparisonWorker, "compareInWorker");
    onTestFinished(() => { solve.mockRestore(); });
    const beforePreview = Date.now();
    const [preview, concurrent] = await Promise.all([previewComparison(avery, pkg), previewComparison(avery, pkg)]);
    expect(solve).toHaveBeenCalledTimes(1);
    const { input, result, inputVersion } = preview.comparison!;
    expect(input.requested.map((r) => [r.position, r.quantity, r.unit])).toEqual([[1, "1200", "LF"], [2, "48", "EA"], [3, "48", "EA"], [5, "12.5", "GAL"]]);
    const by = (rfqId: string) => result.offers.find((o) => o.rfqId === rfqId)!;
    expect(by(cascade)).toMatchObject({ state: "comparable", coveredSubtotal: "1668.60", landedTotal: "1818.60" });
    expect(by(ironline)).toMatchObject({ state: "comparable", landedTotal: "1766.50" });
    expect(by(summit)).toMatchObject({ state: "not_comparable", landedTotal: null, coveredSubtotal: "708.50", reasons: ["Not stated: freight. An unknown amount is not treated as zero."] });
    expect(result.summary).toMatchObject({ kind: "lowest_cost", comparableRfqIds: [cascade, ironline], lowestCostRfqIds: [ironline], suggestedRfqId: ironline });
    expect(result.sourcingPlan).toMatchObject({ status: "no_complete_plan", best: null, notices: ["delivery_commitments_pending", "unresolved_quote"] });
    expect(result.sourcingPlan!.offers.find((o) => o.rfqId === ironline)?.issues).toEqual(["need_by_unverified"]);
    expect(concurrent.comparison).toEqual({ input, result, inputVersion });

    // Both requests arrive after the first solve has populated the packed cache.
    const replays = await Promise.all([previewComparison(avery, pkg), previewComparison(avery, pkg)]);
    for (const { comparison } of replays) {
      expect(comparison?.inputVersion).toBe(inputVersion);
      expect(comparison?.result).toEqual(result);
      expect(comparison?.input).toEqual(input);
    }
    expect(solve).toHaveBeenCalledTimes(1);

    // Decisions validate their input and never run on a comparison the buyer has not seen.
    await expect(reviewRecommendation(avery, pkg, inputVersion, { decision: "choose", rfqId: ironline, rationale: " " })).rejects.toMatchObject({ fieldErrors: { rationale: expect.any(String) } });
    await expect(reviewRecommendation(avery, pkg, inputVersion, { decision: "choose", rfqId: unknownId(), rationale: "x" })).rejects.toMatchObject({ fieldErrors: { rfqId: expect.any(String) } });
    await expect(reviewRecommendation(avery, pkg, inputVersion, { decision: "award", rfqId: ironline, rationale: "x" })).rejects.toMatchObject({ fieldErrors: { decision: expect.any(String) } });
    await expectAppError(reviewRecommendation(avery, pkg, "0".repeat(64), { decision: "choose", rfqId: ironline, rationale: "x" }), "conflict");
    for (const actor of [sam, jordan]) {
      await expectAppError(previewComparison(actor, pkg), "not_found");
      await expectAppError(reviewRecommendation(actor, pkg, inputVersion, { decision: "choose", rfqId: ironline, rationale: "x" }), "not_found");
    }

    const beforeSave = Date.now();
    const beforeDatabaseSave = (await getPool().query("select clock_timestamp() as now")).rows[0].now.getTime();
    const first = await reviewRecommendation(avery, pkg, inputVersion, { decision: "choose", rfqId: ironline, rationale: "Lowest landed total; same lead time." });
    const afterDatabaseSave = (await getPool().query("select clock_timestamp() as now")).rows[0].now.getTime();
    expect(first.outcome).toBe("override");
    const snap = await getSnapshot(avery, first.snapshotId);
    expect(snap).toMatchObject({ inputSha256: expect.stringMatching(/^[a-f0-9]{64}$/), comparatorVersion: COMPARATOR_VERSION, replaced: false });
    expect(snap.asOf.getTime()).toBeGreaterThanOrEqual(beforePreview);
    expect(snap.asOf.getTime()).toBeLessThanOrEqual(beforeSave);
    expect(snap.recommendation.reviewedAt.getTime()).toBeGreaterThanOrEqual(beforeDatabaseSave);
    expect(snap.recommendation.reviewedAt.getTime()).toBeLessThanOrEqual(afterDatabaseSave);
    expect(snap.asOf.toISOString()).toBe(snap.input.evaluatedAt);
    expect(snap.asOf.toISOString()).toBe(input.evaluatedAt);
    expect(snap.asOf.toISOString()).toBe(snap.result.sourcingPlan?.evaluatedAt);
    expect(solveSourcingPlan(snap.input, snap.input.sourcingPlanPolicy)).toEqual(snap.result.sourcingPlan);
    expect(snap.recommendation).toMatchObject({ outcome: "override", selectedSupplierName: "Ironline Building Materials", reviewedByName: "Avery Chen", staleReasons: [] });
    expect(snap.result).toEqual(result);

    const exported = await downloadReviewedSnapshot(avery, first.snapshotId);
    expect(exported.filename).toMatch(/^comparison-concrete-accessories-\d{4}-\d{2}-\d{2}-internal\.csv$/);
    const csv = exported.text;
    expect(csv.split("\r\n")[0]).toBe('\uFEFF"Internal only — not an award or purchase order"');
    for (const part of [
      `"Snapshot","${first.snapshotId}"`,
      `"Input SHA-256","${snap.inputSha256}"`,
      `"Compared as of","${snap.input.evaluatedAt}"`,
      `"Comparison rules version","${COMPARATOR_VERSION}"`,
      '"PACKAGE SOURCING PLAN"',
      '"Status","no_complete_plan"',
      '"Manual single-supplier decision","Supplier chosen as an override"',
      '"Awaiting delivery commitments","',
      '"Chosen supplier","Ironline Building Materials"',
      '"Reviewed by","Avery Chen"',
      '"Comparable","1766.50","1616.50","150.00","Does not apply"',
      '"Not ranked","","708.50","Not stated"',
      '"Not stated: freight. An unknown amount is not treated as zero."',
    ]) {
      expect(csv).toContain(part);
    }
    const legacyWinner = '"Ironline Building Materials has the lowest landed total, at 1766.50 USD."';
    expect(csv).not.toContain(legacyWinner);
    expect(csv).not.toContain('"SUMMARY"');
    expect(renderSnapshotCsv({ ...snap, result: { ...snap.result, sourcingPlan: undefined } })).toContain(legacyWinner);
    for (const actor of [sam, jordan]) {
      await expectAppError(getSnapshot(actor, first.snapshotId), "not_found");
      await expectAppError(downloadReviewedSnapshot(actor, first.snapshotId), "not_found");
    }
    await expectAppError(getSnapshot(avery, unknownId()), "not_found");

    // Cascade revises its price. The old decision goes stale, but its snapshot and export do not change.
    await reviewedQuote(cascade, ["0.8", "4", "17"], {}, "Synthetic revised phone quote");
    const later = await previewComparison(avery, pkg);
    expect(later.comparison!.inputVersion).not.toBe(inputVersion);
    expect(later.comparison!.result.summary).toMatchObject({ kind: "lowest_cost", suggestedRfqId: cascade });
    expect(later.recommendations).toHaveLength(1);
    expect(later.recommendations[0]!.staleReasons).toEqual(["Cascade Rebar Supply: a different quote revision has been reviewed since."]);
    await expectAppError(reviewRecommendation(avery, pkg, inputVersion, { decision: "choose", rfqId: ironline, rationale: "x" }), "conflict");
    expect((await getQuoteView(avery, cascadeQuote)).status).toBe("superseded");
    const stale = await getSnapshot(avery, first.snapshotId);
    expect(stale.result).toEqual(snap.result);
    expect(stale.input).toEqual(input);
    expect((await downloadReviewedSnapshot(avery, first.snapshotId)).text).toBe(csv);

    // A later decision is a new record. Staying with Ironline is still an override.
    const second = await reviewRecommendation(avery, pkg, later.comparison!.inputVersion, { decision: "choose", rfqId: ironline, rationale: "Existing account terms." });
    expect(second.outcome).toBe("override");
    const third = await reviewRecommendation(avery, pkg, later.comparison!.inputVersion, { decision: "insufficient_evidence", rationale: "Waiting on Summit freight." });
    expect(third.outcome).toBe("insufficient_evidence");
    const all = (await previewComparison(avery, pkg)).recommendations;
    expect(all.map((r) => [r.outcome, r.selectedSupplierName, r.staleReasons.length])).toEqual([
      ["insufficient_evidence", null, 0],
      ["override", "Ironline Building Materials", 0],
      ["override", "Ironline Building Materials", 1],
    ]);
    expect((await getSnapshot(avery, first.snapshotId)).replaced).toBe(true);

    // Renaming the package later does not change what was reviewed.
    await startRevision(avery, pkg);
    await savePackage(avery, pkg, (await getPackageView(avery, pkg)).revision.lockVersion, { name: "Renamed package", currency: "USD", needBy: "2027-02-15", deliveryBasis: "supplier_pickup" });
    const renamed = await downloadReviewedSnapshot(avery, first.snapshotId);
    expect(renamed.text).toBe(csv);
    expect(renamed.filename).toBe(exported.filename);

    const db = getPool();
    await expect(db.query(`update recommendations set rationale = 'x' where id = $1`, [first.recommendationId])).rejects.toThrow();
    await expect(db.query(`update comparison_snapshots set result = '{}' where id = $1`, [first.snapshotId])).rejects.toThrow();
    await expect(db.query(`delete from comparison_snapshot_inputs where snapshot_id = $1`, [first.snapshotId])).rejects.toThrow();
    const audit = await db.query(`select event_type, metadata from audit_events where package_id = $1 and event_type in ('recommendation.reviewed', 'comparison.exported') order by occurred_at`, [pkg]);
    expect(audit.rows.map((r) => r.event_type)).toEqual(["recommendation.reviewed", "comparison.exported", "comparison.exported", "recommendation.reviewed", "recommendation.reviewed", "comparison.exported"]);
    // Audit metadata carries ids and hashes, never the reasons or prices. The amount is matched with
    // its decimals: a bare `1766` also occurs inside a hex digest and would fail by chance.
    expect(JSON.stringify(audit.rows)).not.toMatch(/Lowest landed|1766\.50/);
  });
});

it("marks a reviewed split plan stale after a component quote expires without a manual choice", async () => {
  const now = new Date();
  const validUntil = now.toISOString().slice(0, 10);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  onTestFinished(() => { vi.useRealTimers(); });
  const pkg = await reviewedPackage(null);
  const cascade = await sentRfq(pkg, SUPPLIERS.cascade, [1]);
  const ironline = await sentRfq(pkg, SUPPLIERS.ironline, [2, 3, 5]);
  await reviewedQuote(cascade, ["1", "2", "3"], { validUntil });
  await reviewedQuote(ironline, ["1", "2", "3"]);

  // Replay the rule used by older snapshots, before sent RFQ deadlines were checked.
  const runWorker = comparisonWorker.compareInWorker;
  const solve = vi.spyOn(comparisonWorker, "compareInWorker").mockImplementationOnce((orgId, input) =>
    runWorker(orgId, { ...input, offers: input.offers.map((offer) => ({ ...offer, needBy: null })) }),
  );
  onTestFinished(() => { solve.mockRestore(); });
  const { comparison } = await previewComparison(avery, pkg);
  expect(new Set(comparison?.result.sourcingPlan?.best?.offers.map((offer) => offer.rfqId))).toEqual(new Set([cascade, ironline]));
  const { snapshotId } = await reviewRecommendation(avery, pkg, comparison!.inputVersion, { decision: "insufficient_evidence", rationale: "No manual single-supplier choice." });
  expect((await getSnapshot(avery, snapshotId)).recommendation).toMatchObject({ selectedRfqId: null, staleReasons: [] });

  vi.setSystemTime(now.getTime() + 24 * 60 * 60 * 1000);
  const reason = `Cascade Rebar Supply: a package-plan quote expired on ${validUntil}.`;
  const saved = await getSnapshot(avery, snapshotId);
  expect(saved.recommendation.staleReasons).toEqual([reason]);
  expect(saved.result).toEqual(comparison!.result);
  expect((await previewComparison(avery, pkg)).recommendations[0]?.staleReasons).toEqual([reason]);
});

describe("which reply counts", () => {
  it("goes by when the supplier replied: an earlier decline typed in late changes nothing, a later one withdraws the quote", async () => {
    const pkg = await reviewedPackage();
    const rfq = await sentRfq(pkg, SUPPLIERS.cascade);
    const tick = async () => { const now = new Date(); await new Promise((r) => setTimeout(r, 20)); return now; };
    const before = await tick();
    await reviewedQuote(rfq, ["1", "2", "3"]);
    const state = async () => (await previewComparison(avery, pkg)).comparison!.result.offers[0]!.state;
    expect(await state()).toBe("comparable");

    // The decline came before the quote and is only being logged now.
    await recordReply(store, avery, rfq, { status: "declined", repliedAt: before });
    expect(await state()).toBe("comparable");

    // A replacement arrives and waits for review; then a no bid from before it, but after the reviewed quote, is logged.
    const between = await tick();
    await recordReply(store, avery, rfq, { status: "received", repliedAt: new Date(), evidence: { sourceKind: "human_entry", sourceRef: "Replacement by phone" } });
    expect(await state()).toBe("comparable");
    await recordReply(store, avery, rfq, { status: "no_bid", repliedAt: between });
    const { result } = (await previewComparison(avery, pkg)).comparison!;
    expect(result.offers[0]).toMatchObject({ state: "not_comparable", reasons: [expect.stringContaining("no bid")] });
  });
});

describe("export safety", () => {
  it("neutralises spreadsheet formulas and quotes every cell", () => {
    expect(csvCell('=HYPERLINK("http://x.example","a")')).toBe(`"'=HYPERLINK(""http://x.example"",""a"")"`);
    for (const start of ["+1", "-1", "@SUM(A1)", "\tcmd", "\rcmd"]) expect(csvCell(start)).toBe(`"'${start}"`);
    expect(csvCell("Anchor bolt, 3/4 in")).toBe('"Anchor bolt, 3/4 in"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(14)).toBe('"14"');
  });

  it("a supplier-controlled formula in a quote reaches the export as text", async () => {
    const pkg = await reviewedPackage();
    const rfq = await sentRfq(pkg, SUPPLIERS.cascade);
    await reviewedQuote(rfq, ["1", "1", "1"], { paymentTerms: "=cmd|' /C calc'!A0", supplierQuoteRef: "@Q-1" });
    const { inputVersion } = (await previewComparison(avery, pkg)).comparison!;
    // One comparable offer is not a competitive result, so choosing it is recorded as an override.
    const { snapshotId, outcome } = await reviewRecommendation(avery, pkg, inputVersion, { decision: "choose", rfqId: rfq, rationale: "Only supplier that replied." });
    expect(outcome).toBe("override");
    const { text } = await downloadReviewedSnapshot(avery, snapshotId);
    expect(text).toContain(`"'=cmd|' /C calc'!A0"`);
    expect(text).toContain(`"'@Q-1"`);
    expect(text).not.toMatch(/only comparable offer.*not a competitive result/);
    expect(text).not.toMatch(/(^|,)"?[=@]/m);
  });
});

describe("no live send, order or award capability", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(path.join(dir, f)).isDirectory() ? files(path.join(dir, f)) : [path.join(dir, f)]));

  it("the app has no live mail, HTTP client, or purchasing operation", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).join(" ");
    expect(deps).not.toMatch(/nodemailer|sendgrid|mailgun|postmark|resend|twilio|aws-sdk|@aws-sdk|smtp|imap|axios|node-fetch|stripe/i);
    const source = files("src").filter((f) => /\.(ts|tsx)$/.test(f));
    for (const file of source) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/\bfetch\(|XMLHttpRequest|net\.connect|createTransport|mailto:/);
      const exported = [...text.matchAll(/export (?:async )?function (\w+)/g)].map((m) => m[1]!);
      for (const name of exported) {
        if (file === path.join("src", "server", "sourcing", "outbox.ts") && name === "dispatchOutboxJob") continue;
        if (file === path.join("src", "server", "gc-intake", "inquiry.ts") && name === "dispatchNextInquiry") {
          expect(text, file).toContain("new SyntheticMailAdapter<MailEnvelope>()");
          expect(text, file).not.toMatch(/live-gated|LiveGatedMailAdapter/);
          continue;
        }
        if (file === path.join("src", "server", "gc-intake", "followup-result.ts") && name === "dispatchFollowupAttempt") {
          expect(text, file).toContain("new SyntheticMailAdapter<MailEnvelope>()");
          expect(text, file).not.toMatch(/live-gated|LiveGatedMailAdapter/);
          expect(text, file).toContain("mailbox.liveSendEnabled");
          continue;
        }
        if (file === path.join("src", "server", "gc-intake", "gmail-live-followup.ts") && name === "sendLiveFollowup") {
          expect(text, file).toContain('row.status !== "approved"');
          expect(text, file).toContain("canonicalHash(row.envelope) !== row.envelope_sha256");
          expect(text, file).toContain("row.envelope.to !== allowed");
          expect(text, file).toContain("connector.sendTestMime(ctx.operator, mime(envelope), ctx.ready, dispatchable, inquiryThreadId)");
          continue;
        }
        // The Live Pilot's two sends are the same gated path the operator screens use: an approval bound
        // to the stored digest, then a dispatch whose only recipients are the approved directory
        // addresses. The screen's actions can do nothing else, so they are checked the same way.
        if (file === path.join("src", "server", "live-pilot", "work.ts") && name === "sendInquiry") {
          expect(text, file).toContain("await approveLiveInquiry(ctx, row.id, sha256)");
          expect(text, file).toContain("approvedAddresses(ctx.directory)");
          expect(text, file).toContain("sendLiveInquiry(ctx, row.id,");
          continue;
        }
        if (file === path.join("src", "server", "live-pilot", "work.ts") && name === "sendQuestion") {
          expect(text, file).toContain("await approveLiveFollowup(ctx, row.id, row.envelope_sha256)");
          expect(text, file).toContain("approvedAddresses(ctx.directory)");
          expect(text, file).toContain("sendLiveFollowup(ctx, row.id,");
          continue;
        }
        if (file === path.join("src", "app", "live-pilot", "actions.ts") &&
            (name === "sendInquiryAction" || name === "sendQuestionAction")) {
          expect(text, file).toContain("if (!policy.send) throw new Error(");
          expect(text, file).toContain(name === "sendInquiryAction" ? "await sendInquiry(ctx, projectId, inquiryId)"
            : "await sendQuestion(ctx, projectId, followupId)");
          continue;
        }
        if (file === path.join("src", "server", "gc-intake", "gmail-live-test.ts") && name === "sendLiveInquiry") {
          expect(text, file).toContain('row.status !== "approved"');
          expect(text, file).toContain("canonicalHash(row.envelope) !== row.envelope_sha256");
          expect(text, file).toContain("row.envelope.to !== allowed");
          expect(text, file).toContain("connector.sendTestMime(ctx.operator, mime(envelope), ctx.ready, dispatchable)");
          continue;
        }
        expect(name, file).not.toMatch(/^(send|email|dispatch|order|purchase|award|pay|createPo|createPurchaseOrder|negotiate)/i);
      }
    }
    const tables = readdirSync("db/migrations").map((f) => readFileSync(path.join("db/migrations", f), "utf8")).join("\n");
    expect([...tables.matchAll(/create table (\w+)/g)].map((m) => m[1]).join(" ")).not.toMatch(/order|award|payment|invoice/);
  });
});
