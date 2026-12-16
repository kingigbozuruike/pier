import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { approveBatch, configureSourcingMailbox, prepareApprovalBatch } from "../../src/server/sourcing/approval";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { getSourcingReview, initialLot } from "../../src/server/sourcing/review-queue";
import { getSourcingRun, startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import { FIXTURE_TODAY, electricalDirectory, electricalJob, electricalTakeoff } from "../fixtures/sourcing/harness";
import { avery, expectAppError, sam, tempStore } from "./helpers";

let runId: string;
beforeAll(async () => {
  await importSupplierDirectory(avery, electricalDirectory());
  ({ runId } = await startSourcingFromTakeoff(await tempStore(), avery, electricalJob({ jobReference: `QUEUE-${randomUUID()}` }), electricalTakeoff(), { today: FIXTURE_TODAY }));
  await drainJobs(JOB_DEFINITIONS);
});
afterAll(closePool);

it("does not expose the pinned directory or batch across tenants", async () => {
  await expectAppError(getSourcingReview(sam, runId), "not_found");
});

it("reads lots by lot number with joined lines, lot-scoped exceptions and the thin-coverage warning to accept", async () => {
  const review = await getSourcingReview(avery, runId);
  expect(review.run.status).toBe("needs_batch_approval");
  expect(review.lots.map((l) => l.lotNo)).toEqual(review.run.plan!.lots.map((l) => l.lotNo).sort((a, b) => a - b));
  for (const lot of review.lots) {
    expect(lot.lotId).toMatch(/^[0-9a-f-]{36}$/);
    expect(lot.lines.length).toBe(review.run.plan!.lots.find((l) => l.lotNo === lot.lotNo)!.lines.length);
    expect(lot.lines.every((l) => l.description && l.quantity && l.unit)).toBe(true);
  }
  const thin = review.lots.filter((l) => l.coverage === "thin");
  expect(thin).toHaveLength(1);
  expect(thin[0]!.state).toBe("review");
  expect(thin[0]!.exceptions.map((e) => e.kind)).toEqual(["thin_coverage"]);
  expect(review.coverageWarnings).toEqual([{ id: thin[0]!.exceptions[0]!.id, lotNo: thin[0]!.lotNo, message: thin[0]!.exceptions[0]!.message }]);
  // Unrecognised, incomplete and look-alike rows are not tied to a lot.
  expect(review.scopeExceptions.map((e) => e.kind).sort()).toEqual(["incomplete_line", "look_alike_lines", "unclassified_line"]);
  expect(review.initialLotNo).toBe(thin[0]!.lotNo);
});

it("keeps service area, preference and the would-be contact for excluded suppliers from the pinned directory", async () => {
  const review = await getSourcingReview(avery, runId);
  const wire = review.lots.find((l) => l.categoryCode === "electrical.wire")!;
  const faraway = wire.candidates.find((c) => c.supplierName.startsWith("Faraway"))!;
  expect(faraway).toMatchObject({ decision: "excluded", contact: null, servicePostalPrefixes: ["100", "101"] });
  expect(faraway.reasons).toContain("outside_service_area");
  expect(faraway.plannedContact?.email).toMatch(/@/);
  const brightway = wire.candidates.find((c) => c.supplierName.startsWith("Brightway"))!;
  expect(brightway.decision).toBe("excluded");
  expect(brightway.preference?.preference).toBe("do_not_use");
  const relay = review.lots.find((l) => l.categoryCode === "electrical.devices")!.candidates.find((c) => c.supplierName.startsWith("Relay"))!;
  expect(relay.plannedContact).toBeNull();
  const volt = review.directory.suppliers.find((s) => s.name.startsWith("Volt Supply"))!;
  expect(volt.categoryIds).toHaveLength(2);
  expect(volt.preferences[0]!.preference).toBe("preferred");
  expect(review.directory.plannedAt).toEqual(review.run.plannedAt);
});

it("reads the prepared batch without writing and approves it only with exactly the current warnings accepted", async () => {
  expect((await getSourcingReview(avery, runId)).batch).toBeNull();
  const mailbox = await configureSourcingMailbox(avery, { address: `queue-${randomUUID()}@buyer.example`, displayName: "Synthetic queue", enabled: true });
  const prepared = await prepareApprovalBatch(avery, runId, { mailboxId: mailbox.id });
  const review = await getSourcingReview(avery, runId);
  expect(review.batch).toMatchObject({ id: prepared.approvalId, sha256: prepared.batchSha256, status: "draft", mailbox: { id: mailbox.id, provider: "synthetic" } });
  const proposed = review.run.plan!.proposedRequests;
  expect(review.batch!.items).toHaveLength(proposed.length);
  for (const item of review.batch!.items) {
    const request = proposed.find((r) => r.supplierId === item.supplierId)!;
    expect(item).toMatchObject({ supplierName: request.supplierName, lineCount: request.lineIds.length, lotNos: [...request.lotNos].sort((a, b) => a - b) });
  }
  expect(prepared.coverageWarningIds).toEqual(review.coverageWarnings.map((w) => w.id));

  const batch = review.batch!;
  const base = { approvalId: batch.id, expectedBatchSha256: batch.sha256, mailboxId: batch.mailbox.id };
  await expectAppError(approveBatch(avery, runId, base), "conflict");
  await expectAppError(approveBatch(avery, runId, { ...base, acknowledgedWarningIds: [String(Number.MAX_SAFE_INTEGER)] }), "conflict");
  const ids = review.coverageWarnings.map((w) => w.id);
  await expectAppError(approveBatch(avery, runId, { ...base, acknowledgedWarningIds: [...ids, ...ids] }), "conflict");
  expect((await getSourcingRun(avery, runId)).status).toBe("needs_batch_approval");
  expect((await getPool().query("select id from outbound_messages where run_id = $1", [runId])).rows).toEqual([]);

  await approveBatch(avery, runId, { ...base, acknowledgedWarningIds: ids });
  const run = await getSourcingRun(avery, runId);
  expect(run.status).toBe("dispatching");
  const lot = review.lots.find((l) => l.coverage === "thin")!;
  expect(run.events.slice(-2).map((e) => [e.from, e.to, e.reason])).toEqual([
    ["needs_batch_approval", "needs_batch_approval", `Accepted thin coverage with this approval: lot ${lot.lotNo} (${lot.categoryName}), warning ${ids[0]}`],
    ["needs_batch_approval", "dispatching", "batch_approved"],
  ]);
  const { rows: [audit] } = await getPool().query(
    "select metadata from audit_events where event_type = 'sourcing.batch_approved' and entity_id = $1", [batch.id]);
  expect(audit.metadata.acknowledgedWarnings).toEqual([{ exceptionId: ids[0], kind: "thin_coverage", lotNo: lot.lotNo }]);
  await drainJobs(JOB_DEFINITIONS);
});

it("words ambiguous rows with one takeoff row and category display names, keeping the engine message for the trace", async () => {
  const tag = randomUUID().slice(0, 8);
  await importSupplierDirectory(avery, { categories: [
    { code: `electrical.${tag}`, name: "Lighting", terms: [`twin fixture ${tag}`] },
    { code: `render.${tag}`, name: "Lighting", terms: [`twin fixture ${tag}`] },
  ], suppliers: [] });
  const { runId: ambiguousRun } = await startSourcingFromTakeoff(await tempStore(), avery, electricalJob({ jobReference: `AMBIG-${tag}` }),
    { filename: "ambiguous.csv", bytes: Buffer.from(`Item,Description,Spec,Qty,UOM,Notes\nA-1,Twin fixture ${tag},4000K,2,EA,\n`) }, { today: FIXTURE_TODAY });
  await drainJobs(JOB_DEFINITIONS);
  const review = await getSourcingReview(avery, ambiguousRun);
  const ambiguous = review.scopeExceptions.find((e) => e.kind === "ambiguous_category")!;
  expect(ambiguous.displayMessage).toBe(`Takeoff row 2: Twin fixture ${tag} matches two categories equally: Lighting (electrical) and Lighting (render).`);
  expect(ambiguous.message).toContain(`electrical.${tag}`);
});

it("selects the first blocked lot, then the first lot to review, then lot 1", () => {
  expect(initialLot([{ lotNo: 1, state: "ready" }, { lotNo: 2, state: "review" }, { lotNo: 3, state: "blocked" }])).toBe(3);
  expect(initialLot([{ lotNo: 1, state: "ready" }, { lotNo: 2, state: "review" }])).toBe(2);
  expect(initialLot([{ lotNo: 1, state: "ready" }])).toBe(1);
  expect(initialLot([])).toBeNull();
});
