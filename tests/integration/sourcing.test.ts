import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { previewComparison } from "../../src/server/comparison/service";
import { closePool, getPool, withTx } from "../../src/server/db/pool";
import { createPackage, getPackageView, reviewScope, startRevision } from "../../src/server/packages/service";
import { attestSent, createRfq, finaliseRfq, getRfqView } from "../../src/server/rfqs/service";
import { directoryLockKey, importSupplierDirectory } from "../../src/server/sourcing/directory";
import {
  getSourcingRun,
  planSourcingRunJob,
  replaySourcingRun,
  startSourcingFromTakeoff,
  type RunView,
} from "../../src/server/sourcing/service";
import { renderDecisionTrace } from "../../src/server/sourcing/trace";
import { drainJobs } from "../../src/server/workflow/jobs";
import { JOB_DEFINITIONS } from "../../src/server/workflow/registry";
import type { LocalFileStore } from "../../src/server/storage/object-store";
import { FIXTURE_TODAY, electricalDirectory, electricalJob, electricalTakeoff, scaleFixture } from "../fixtures/sourcing/harness";
import { avery, expectAppError, jordan, sam, tempStore, unknownId } from "./helpers";

const opts = { today: FIXTURE_TODAY };
let store: LocalFileStore;
const csv = (text: string, filename = "takeoff.csv") => ({ filename, bytes: Buffer.from(text) });
const lot = (view: RunView, code: string) => view.plan!.lots.find((l) => l.categoryCode === code)!;
const countRows = async (table: string, where = "true", params: unknown[] = []) =>
  (await getPool().query(`select count(*)::int as n from ${table} where ${where}`, params)).rows[0].n as number;

const markSent = async (packageId: string, supplierId: string) => {
  const { id } = await createRfq(avery, packageId, supplierId);
  const exp = async () => {
    const { revision } = await getRfqView(avery, id);
    return { revisionNo: revision.revisionNo, version: revision.lockVersion };
  };
  await finaliseRfq(avery, id, await exp());
  await attestSent(avery, id, await exp(), { sentAt: new Date(), confirmed: true });
};

beforeAll(async () => {
  store = await tempStore();
  await importSupplierDirectory(avery, electricalDirectory());
});
afterAll(closePool);

describe("headless takeoff to sourcing plan", () => {
  let runId: string;
  let view: RunView;

  it("creates the job, package and a planning run from one upload, before any planning", async () => {
    const result = await startSourcingFromTakeoff(store, avery, electricalJob(), electricalTakeoff(), opts);
    expect(result).toMatchObject({ replay: false, revisionNo: 1, supersededRunId: null, rows: { total: 14, blank: 1, lines: 13, needsAttention: 1 } });
    runId = result.runId;
    const before = await getSourcingRun(avery, runId);
    expect(before.status).toBe("planning");
    expect(before.plan).toBeNull();
    expect(before.project).toMatchObject({ name: "Riverside Medical Office (synthetic)", jobReference: "NB-ELEC-0001" });
    expect(before.jobs).toEqual([{ kind: "plan_sourcing_run", status: "queued", attempts: 0, lastError: null }]);
    // Every source row is kept; the malformed one is out of scope, not dropped; the repeat is kept.
    expect(before.lines).toHaveLength(13);
    expect(before.lines.filter((l) => l.itemRef === "E-301")).toHaveLength(2);
    expect(before.lines.find((l) => l.itemRef === "E-305")).toMatchObject({ selected: false, quantity: null });
  });

  it("plans in the background into lots with routed suppliers and stops for batch approval", async () => {
    expect(await drainJobs(JOB_DEFINITIONS)).toMatchObject({ succeeded: 1, failed: 0 });
    view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("needs_batch_approval");
    expect(view.plan!.lots.map((l) => [l.categoryCode, l.lines.length, l.coverage])).toEqual([
      ["electrical.devices", 5, "ready"],
      ["electrical.lighting", 3, "thin"],
      ["electrical.wire", 3, "ready"],
    ]);
    expect(view.plan!.summary).toMatchObject({ linesInScope: 12, linesInLots: 11, linesNeedingAttention: 2, lots: 3 });
    expect(view.events.map((e) => `${e.from ?? "-"}>${e.to}`)).toEqual(["->planning", "planning>needs_batch_approval"]);
    expect(view.events[1]!.actor).toBe("Pier (system)");
  });

  it("explains every routing decision", () => {
    const wire = lot(view, "electrical.wire");
    const decision = (name: string) => wire.candidates.find((c) => c.supplierName.startsWith(name))!;
    expect(wire.invitedCount).toBe(3);
    // The contractor's preferred wire supplier ranks first.
    expect(decision("Volt Supply")).toMatchObject({ decision: "invited", rank: 1 });
    expect(decision("Volt Supply").reasons).toContain("contractor_preferred");
    expect(decision("Faraway").reasons).toEqual(["outside_service_area"]);
    expect(decision("Alloy Cable")).toMatchObject({ decision: "excluded", reasons: ["cannot_supply_lines"] });
    expect(decision("Brightway").reasons).toEqual(["contractor_do_not_use"]);
    expect(decision("Metro").contact).toMatchObject({ email: "rfq@metroelectric.example" });

    const lighting = lot(view, "electrical.lighting");
    expect(lighting.candidates.filter((c) => c.decision === "invited").map((c) => c.supplierName)).toEqual(["Metro Electric Supply (synthetic)"]);
    const lightingReasons = Object.fromEntries(lighting.candidates.map((c) => [c.supplierName.split(" (")[0], c.reasons]));
    expect(lightingReasons["Beacon Lighting"]).toEqual(["rfq_contact_not_designated"]);
    expect(lightingReasons["Northstar Fixtures"]).toEqual(["service_area_unknown"]);
    expect(lightingReasons["Lumen House"]).toEqual(["cannot_supply_lines"]);

    const devices = lot(view, "electrical.devices");
    expect(devices.eligibleCount).toBe(5);
    expect(devices.invitedCount).toBe(4);
    expect(devices.candidates.filter((c) => c.decision === "eligible_not_invited")).toHaveLength(1);
    expect(devices.candidates[0]!.supplierName).toBe("Switchgear Direct (synthetic)");
    expect(devices.candidates.find((c) => c.supplierName.startsWith("Relay"))!.reasons).toEqual(["no_active_contact"]);
    // "Wire nut" is a device, not wire: the more specific term wins.
    const wireNut = view.lines.find((l) => l.itemRef === "E-304")!;
    expect(devices.lines.find((l) => l.lineId === wireNut.id)!.matchedTerms).toEqual(["wire nut"]);
  });

  it("keeps unknown material, malformed rows, thin coverage and repeats visible as scoped exceptions", () => {
    const kinds = view.exceptions.map((e) => `${e.severity}:${e.kind}`);
    expect(kinds.sort()).toEqual(["blocking:incomplete_line", "blocking:unclassified_line", "warning:look_alike_lines", "warning:thin_coverage"]);
    expect(view.exceptions.find((e) => e.kind === "unclassified_line")!.message).toContain("Seismic bracing kit");
    expect(view.exceptions.find((e) => e.kind === "incomplete_line")!.message).toContain('"TBD"');
  });

  it("proposes one request per supplier covering all of its lots, and sends nothing", async () => {
    const requests = view.plan!.proposedRequests;
    // Each request carries exactly the lots its supplier is invited to, with every line of those lots.
    for (const r of requests) {
      const invitedLots = view.plan!.lots.filter((l) => l.candidates.some((c) => c.supplierId === r.supplierId && c.decision === "invited"));
      expect(r.lotNos).toEqual(invitedLots.map((l) => l.lotNo));
      expect([...r.lineIds].sort()).toEqual(invitedLots.flatMap((l) => l.lines.map((x) => x.lineId)).sort());
    }
    // The only lighting supplier also covers wire, so it gets one request for both.
    const metro = requests.find((r) => r.supplierName.startsWith("Metro"))!;
    expect(metro.lotNos).toEqual(expect.arrayContaining([2, 3]));
    expect(new Set(requests.map((r) => r.supplierId)).size).toBe(requests.length);
    const stored = await countRows("sourcing_proposed_requests", "run_id = $1", [runId]);
    expect(stored).toBe(requests.length);
    // Zero sends before approval: no RFQ (and so no sent attestation) exists for this package.
    expect(await countRows("rfqs", "package_id = $1", [view.packageId])).toBe(0);
  });

  it("writes an audit trail and a readable decision trace", async () => {
    const { rows } = await getPool().query(
      `select event_type, metadata from audit_events where org_id = $1 and package_id = $2 order by id`,
      [avery.orgId, view.packageId],
    );
    expect(rows.map((r) => r.event_type)).toEqual([
      "package.created",
      "takeoff.uploaded",
      "takeoff.mapping_applied",
      "package.scope_reviewed",
      "sourcing_run.created",
      "sourcing_run.planned",
    ]);
    expect(rows.at(-1)!.metadata).toMatchObject({ performedBy: "system", outputSha256: view.outputSha256 });
    const trace = renderDecisionTrace(view);
    expect(trace).toContain("Lot 3: Wire and cable");
    expect(trace).toContain("nothing has been sent");
  });

  it("returns the same run when the identical takeoff is submitted again", async () => {
    const again = await startSourcingFromTakeoff(store, avery, electricalJob(), electricalTakeoff(), opts);
    expect(again).toMatchObject({ runId, replay: true });
    expect(await countRows("packages", "project_id = $1", [view.project.id])).toBe(1);
    expect(await countRows("sourcing_runs", "project_id = $1", [view.project.id])).toBe(1);
  });

  it("replays from pinned facts even after routing data changes", async () => {
    await importSupplierDirectory(avery, {
      categories: [],
      suppliers: [
        {
          name: "Late Entrant Wire (synthetic)",
          contacts: [{ name: "Lia Late", email: "lia@latewire.example" }],
          capabilities: [{ category: "electrical.wire" }],
          servicePostalPrefixes: ["787"],
        },
      ],
    });
    const replay = await replaySourcingRun(avery, runId);
    expect(replay).toMatchObject({ identical: true, pinnedOutputSha256: view.outputSha256, reason: null });
    const after = await getSourcingRun(avery, runId);
    expect(after.plan).toEqual(view.plan);
  });

  it("freezes the plan and the workflow edges in the database", async () => {
    await expect(getPool().query(`update sourcing_lots set coverage = 'ready' where run_id = $1`, [runId])).rejects.toThrow(/immutable/);
    await expect(getPool().query(`update sourcing_runs set output = '{}' where id = $1`, [runId])).rejects.toThrow(/frozen/);
    await expect(getPool().query(`update sourcing_runs set status = 'recommendation_ready' where id = $1`, [runId])).rejects.toThrow(
      /cannot move from needs_batch_approval to recommendation_ready/,
    );
    await expect(getPool().query(`delete from sourcing_runs where id = $1`, [runId])).rejects.toThrow(/never deleted/);
  });

  it("replaces a not-yet-dispatched run when a corrected takeoff arrives for the same package", async () => {
    const corrected = electricalTakeoff().bytes.toString().replace("TBD", "18");
    const result = await startSourcingFromTakeoff(store, avery, electricalJob(), csv(corrected, "electrical-takeoff-v2.csv"), opts);
    expect(result).toMatchObject({ replay: false, revisionNo: 2, supersededRunId: runId });
    const old = await getSourcingRun(avery, runId);
    expect(old).toMatchObject({ status: "superseded", supersededBy: result.runId });
    expect(old.plan).toEqual(view.plan);
    await drainJobs(JOB_DEFINITIONS);
    const next = await getSourcingRun(avery, result.runId);
    expect(next.status).toBe("needs_batch_approval");
    expect(next.exceptions.some((e) => e.kind === "incomplete_line")).toBe(false);
    expect(lot(next, "electrical.devices").lines).toHaveLength(6);
  });

  it("will not replace a run that has gone to suppliers", async () => {
    const job = electricalJob({ jobReference: "NB-ELEC-DISPATCHED" });
    const started = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    await getPool().query(`update sourcing_runs set status = 'dispatching' where id = $1`, [started.runId]);
    const changed = csv(electricalTakeoff().bytes.toString().replace("5000", "5200"));
    await expectAppError(startSourcingFromTakeoff(store, avery, job, changed, opts), "conflict");
  });
});

describe("same takeoff, changed job details", () => {
  const original = electricalJob({ jobReference: "NB-CTX-0001" });
  const moved = electricalJob({
    jobReference: "NB-CTX-0001",
    needBy: "2027-04-15",
    deliveryLocation: "Remote site (synthetic)",
    deliveryPostalCode: "99999",
  });
  let first: RunView;
  let second: RunView;

  it("re-plans the same scope as a new revision instead of replaying the old routing", async () => {
    const started = await startSourcingFromTakeoff(store, avery, original, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    first = await getSourcingRun(avery, started.runId);
    expect(first.plan!.proposedRequests.length).toBeGreaterThan(0);
    const artifactsBefore = await countRows("artifacts", "project_id = $1", [first.project.id]);

    const result = await startSourcingFromTakeoff(store, avery, moved, electricalTakeoff(), opts);
    expect(result).toMatchObject({ replay: false, revisionNo: 2, supersededRunId: first.id });
    // The file is not stored again; the new run points at the same import and scope.
    expect(await countRows("artifacts", "project_id = $1", [first.project.id])).toBe(artifactsBefore);
    const old = await getSourcingRun(avery, first.id);
    expect(old).toMatchObject({ status: "superseded", supersededBy: result.runId, plan: first.plan });
    expect(old.events.at(-1)!.reason).toBe(
      "Job details changed (need-by date, delivery location, delivery postal code); re-planned the same takeoff",
    );

    await drainJobs(JOB_DEFINITIONS);
    second = await getSourcingRun(avery, result.runId);
    expect(second.job).toMatchObject({ needBy: "2027-04-15", deliveryLocation: "Remote site (synthetic)", deliveryPostalCode: "99999" });
    expect(second.takeoffSha256).toBe(first.takeoffSha256);
    const scope = (v: RunView) => v.lines.map((l) => [l.sourceRowNumber, l.description, l.quantity, l.unit, l.selected]);
    expect(scope(second)).toEqual(scope(first));
    // Nobody in the synthetic directory serves 99999, so no stale recipients carry over.
    expect(second.plan!.proposedRequests).toEqual([]);
  });

  it("replays once the new details are the current ones, and re-plans again on a switch back", async () => {
    const again = await startSourcingFromTakeoff(store, avery, moved, electricalTakeoff(), opts);
    expect(again).toMatchObject({ runId: second.id, replay: true, revisionNo: 2 });

    const back = await startSourcingFromTakeoff(store, avery, original, electricalTakeoff(), opts);
    expect(back).toMatchObject({ replay: false, revisionNo: 3, supersededRunId: second.id });
    await drainJobs(JOB_DEFINITIONS);
    const third = await getSourcingRun(avery, back.runId);
    // Same recipients and lots; line ids are new because each revision holds its own copy of the scope.
    const recipients = (v: RunView) => v.plan!.proposedRequests.map(({ supplierId, contact, lotNos, lineIds }) => [supplierId, contact.id, lotNos, lineIds.length]);
    expect(recipients(third)).toEqual(recipients(first));
  });

  it("refuses to change job details once requests have gone to suppliers", async () => {
    const job = electricalJob({ jobReference: "NB-CTX-DISPATCHED" });
    const started = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    await getPool().query(`update sourcing_runs set status = 'dispatching' where id = $1`, [started.runId]);
    await expectAppError(
      startSourcingFromTakeoff(store, avery, { ...job, responseDue: "2027-02-25" }, electricalTakeoff(), opts),
      "conflict",
    );
    expect(await countRows("sourcing_runs", "package_id = $1", [started.packageId])).toBe(1);
  });
});

describe("replacing a run", () => {
  it("refuses once an RFQ for the package was sent by hand, though the run never dispatched", async () => {
    const job = electricalJob({ jobReference: "NB-MANUAL-SENT" });
    const started = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, started.runId);
    await markSent(started.packageId, view.plan!.proposedRequests[0]!.supplierId);
    expect(view.status).toBe("needs_batch_approval");

    await expectAppError(startSourcingFromTakeoff(store, avery, { ...job, needBy: "2027-05-01" }, electricalTakeoff(), opts), "conflict");
    const changed = csv(electricalTakeoff().bytes.toString().replace("5000", "5200"));
    await expectAppError(startSourcingFromTakeoff(store, avery, job, changed, opts), "conflict");
    expect(await countRows("sourcing_runs", "package_id = $1", [started.packageId])).toBe(1);
    expect((await getSourcingRun(avery, started.runId)).status).toBe("needs_batch_approval");
  });

  it("will not re-plan an old takeoff over scope the buyer revised since", async () => {
    const job = electricalJob({ jobReference: "NB-REVISED-SCOPE" });
    const started = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    await startRevision(avery, started.packageId);
    const draft = await getPackageView(avery, started.packageId);
    expect(await reviewScope(avery, started.packageId, draft.revision.lockVersion, { okToSource: true })).toEqual({ revisionNo: 2 });

    await expectAppError(startSourcingFromTakeoff(store, avery, { ...job, needBy: "2027-05-01" }, electricalTakeoff(), opts), "conflict");
    expect(await countRows("sourcing_runs", "package_id = $1", [started.packageId])).toBe(1);
    expect(await countRows("package_revisions", "package_id = $1", [started.packageId])).toBe(2);
    expect((await getSourcingRun(avery, started.runId)).status).toBe("needs_batch_approval");
  });

  it("refuses a new takeoff when the job has two packages with its name", async () => {
    const job = electricalJob({ jobReference: "NB-DUP-NAME" });
    const started = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, started.runId);
    await createPackage(avery, started.projectId, { name: view.packageName.toUpperCase() });

    const changed = csv(electricalTakeoff().bytes.toString().replace("5000", "5200"));
    await expectAppError(startSourcingFromTakeoff(store, avery, job, changed, opts), "conflict");
    expect((await getSourcingRun(avery, started.runId)).status).toBe("needs_batch_approval");
  });
});

describe("input validation", () => {
  it("rejects files not in the documented format, and stores nothing", async () => {
    const before = await countRows("artifacts");
    await expectAppError(
      startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-BAD-1" }), csv("Part,Count\nWidget,3\n"), opts),
      "validation",
    );
    await expectAppError(
      startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-BAD-2" }), csv("Description,Qty,UOM\nWidget,lots,EA\n"), opts),
      "validation",
    );
    expect(await countRows("artifacts")).toBe(before);
    expect(await countRows("projects", "job_reference like 'NB-BAD-%'")).toBe(0);
  });

  it("states the real size limit, and says so separately for an empty file", async () => {
    const limit = 2 * 1024 * 1024;
    const header = "Item,Description,Spec,Qty,Unit,Notes\nE-1,Widget,,1,EA,";
    const big = csv(header.padEnd(limit + 1, " "));
    await expect(startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-BIG" }), big, opts)).rejects.toMatchObject({
      code: "validation",
      message: "The takeoff file is larger than the 2 MB limit",
    });
    await expect(startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-EMPTY" }), csv(""), opts)).rejects.toMatchObject({
      code: "validation",
      message: "The takeoff file is empty",
    });
  });

  it("requires complete job context", async () => {
    const file = electricalTakeoff();
    await expectAppError(startSourcingFromTakeoff(store, avery, electricalJob({ deliveryPostalCode: null }), file, opts), "validation");
    await expectAppError(
      startSourcingFromTakeoff(store, avery, electricalJob({ deliveryBasis: "other", deliveryNotes: "Crane lift (synthetic)", deliveryPostalCode: null }), file, opts),
      "validation",
    );
    await expectAppError(startSourcingFromTakeoff(store, avery, electricalJob({ needBy: "2026-12-01" }), file, opts), "validation");
    await expectAppError(startSourcingFromTakeoff(store, avery, electricalJob({ responseDue: "2027-04-01" }), file, opts), "validation");
    await expectAppError(startSourcingFromTakeoff(store, avery, electricalJob({ currency: "BTC" as "USD" }), file, opts), "validation");
  });

  it("does not check service areas for a pickup job", async () => {
    const result = await startSourcingFromTakeoff(
      store,
      avery,
      electricalJob({ jobReference: "NB-PICKUP", deliveryBasis: "supplier_pickup", deliveryLocation: null, deliveryPostalCode: null }),
      electricalTakeoff(),
      opts,
    );
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, result.runId);
    const northstar = lot(view, "electrical.lighting").candidates.find((c) => c.supplierName.startsWith("Northstar"))!;
    expect(northstar.decision).toBe("invited");
    expect(northstar.reasons).toContain("pickup_no_area_check");
  });
});

describe("tenancy and access", () => {
  let runId: string;
  beforeAll(async () => {
    runId = (await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-TENANCY" }), electricalTakeoff(), opts)).runId;
    await drainJobs(JOB_DEFINITIONS);
  });

  it("hides runs from other orgs and from non-members", async () => {
    await expectAppError(getSourcingRun(sam, runId), "not_found");
    await expectAppError(getSourcingRun(jordan, runId), "not_found");
    await expectAppError(replaySourcingRun(sam, runId), "not_found");
    await expectAppError(getSourcingRun(avery, unknownId()), "not_found");
    await expectAppError(getSourcingRun(avery, "not-a-uuid"), "not_found");
  });

  it("routes only to the uploading org's suppliers", async () => {
    // Org B has no routing data, so its identical upload finds no lots at all.
    const result = await startSourcingFromTakeoff(store, sam, electricalJob({ jobReference: "NB-TENANCY" }), electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(sam, result.runId);
    expect(view.status).toBe("blocked");
    expect(view.plan!.lots).toEqual([]);
    expect(view.project.id).not.toBe((await getSourcingRun(avery, runId)).project.id);
  });

  it("only lets admins change routing data", async () => {
    await expectAppError(importSupplierDirectory(jordan, { categories: [], suppliers: [] }), "forbidden");
    await expectAppError(
      importSupplierDirectory(avery, { categories: [], suppliers: [{ name: "X (synthetic)", capabilities: [{ category: "no.such" }] }] }),
      "validation",
    );
  });
});

describe("durable planning jobs", () => {
  it("survives a worker that dies mid-job: the lease expires and the job runs exactly once", async () => {
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-CRASH" }), electricalTakeoff(), opts);
    // Simulate a worker that claimed the job and died.
    await getPool().query(
      `update workflow_jobs set status = 'running', attempts = 1, locked_by = 'dead-worker', locked_until = now() - interval '1 second'
        where run_id = $1`,
      [runId],
    );
    const [a, b] = await Promise.all([drainJobs(JOB_DEFINITIONS, { workerId: "w1" }), drainJobs(JOB_DEFINITIONS, { workerId: "w2" })]);
    expect(a.succeeded + b.succeeded).toBe(1);
    const view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("needs_batch_approval");
    expect(view.jobs).toEqual([{ kind: "plan_sourcing_run", status: "succeeded", attempts: 2, lastError: null }]);
    expect(await countRows("sourcing_lots", "run_id = $1", [runId])).toBe(3);
    // Running the handler again is a no-op.
    await withTx((tx) => planSourcingRunJob.run(tx, { jobId: unknownId(), orgId: avery.orgId, runId, kind: "plan_sourcing_run", attempt: 9 }));
    expect(await countRows("sourcing_lots", "run_id = $1", [runId])).toBe(3);
  });

  it("retries with backoff and, after the last attempt, blocks the run with a visible exception", async () => {
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-FAIL" }), electricalTakeoff(), opts);
    await getPool().query(`update workflow_jobs set max_attempts = 2 where run_id = $1`, [runId]);
    const failing = { ...JOB_DEFINITIONS, plan_sourcing_run: { ...planSourcingRunJob, run: async () => Promise.reject(new Error("simulated outage")) } };
    expect(await drainJobs(failing)).toMatchObject({ retry: 1 });
    const queued = await getPool().query(`select status, run_after > now() as later, last_error from workflow_jobs where run_id = $1`, [runId]);
    expect(queued.rows[0]).toMatchObject({ status: "queued", later: true, last_error: "simulated outage" });
    await getPool().query(`update workflow_jobs set run_after = now() where run_id = $1`, [runId]);
    expect(await drainJobs(failing)).toMatchObject({ failed: 1 });
    const view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("blocked");
    expect(view.exceptions.map((e) => e.kind)).toEqual(["planning_failed"]);
    expect(view.events.at(-1)).toMatchObject({ from: "planning", to: "blocked", actor: "Pier (system)" });
  });

  it("re-plans a run whose planning failed when the same takeoff is submitted again", async () => {
    const job = electricalJob({ jobReference: "NB-FAIL-RETRY" });
    const { runId, packageId } = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await getPool().query(`update workflow_jobs set max_attempts = 1 where run_id = $1`, [runId]);
    const failing = { ...JOB_DEFINITIONS, plan_sourcing_run: { ...planSourcingRunJob, run: async () => Promise.reject(new Error("simulated outage")) } };
    expect(await drainJobs(failing)).toMatchObject({ failed: 1 });
    expect((await getSourcingRun(avery, runId)).status).toBe("blocked");

    const retried = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    expect(retried).toMatchObject({ replay: false, revisionNo: 2, supersededRunId: runId, packageId });
    expect((await getSourcingRun(avery, runId)).events.at(-1)).toMatchObject({
      to: "superseded",
      reason: "Planning failed; re-planned the same takeoff when it was submitted again",
    });
    await drainJobs(JOB_DEFINITIONS);
    expect((await getSourcingRun(avery, retried.runId)).status).toBe("needs_batch_approval");
    expect(await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts)).toMatchObject({ runId: retried.runId, replay: true });
  });
});

describe("directory fixes after planning", () => {
  const addSupplier = (name: string, email: string, categories: string[]) =>
    importSupplierDirectory(avery, {
      categories: [],
      suppliers: [
        {
          name,
          contacts: [{ name: "Fran Reach", email }],
          capabilities: categories.map((category) => ({ category })),
          servicePostalPrefixes: ["999"],
        },
      ],
    });

  it("re-plans an unchanged upload against the fixed directory, and replays once nothing changed", async () => {
    const job = electricalJob({ jobReference: "NB-DIR-FIX", deliveryPostalCode: "99999" });
    const first = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    expect((await getSourcingRun(avery, first.runId)).status).toBe("blocked");
    expect(await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts)).toMatchObject({ runId: first.runId, replay: true });

    await addSupplier("Far Reach Electric (synthetic)", "fran@farreach.example", ["electrical.wire", "electrical.lighting", "electrical.devices"]);
    const replanned = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    expect(replanned).toMatchObject({ replay: false, revisionNo: 2, supersededRunId: first.runId, packageId: first.packageId });
    const old = await getSourcingRun(avery, first.runId);
    expect(old.status).toBe("superseded");
    expect(old.plan).not.toBeNull();
    expect(old.events.at(-1)?.reason).toMatch(/^Supplier directory changes alter this plan's routing/);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, replanned.runId);
    expect(view.status).toBe("needs_batch_approval");
    expect(view.plan!.lots.every((l) => l.candidates.some((c) => c.supplierName.startsWith("Far Reach") && c.decision === "invited"))).toBe(true);
    expect(await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts)).toMatchObject({ runId: replanned.runId, replay: true });
  });

  it("replays when a directory change leaves this takeoff's routing as it was", async () => {
    const job = electricalJob({ jobReference: "NB-DIR-UNRELATED" });
    const first = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    const copperline = electricalDirectory().suppliers.find((s) => s.name.startsWith("Copperline"))!;
    await importSupplierDirectory(avery, { categories: [], suppliers: [{ ...copperline, servicePostalPrefixes: [...copperline.servicePostalPrefixes!, "555"] }] });
    await addSupplier("Elsewhere Electric (synthetic)", "elle@elsewhere.example", ["electrical.wire"]);

    expect(await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts)).toMatchObject({ runId: first.runId, replay: true });
    expect(await countRows("sourcing_runs", "package_id = $1", [first.packageId])).toBe(1);
    expect((await getSourcingRun(avery, first.runId)).status).toBe("needs_batch_approval");
  });

  it("replays instead of re-planning once an RFQ for the package was sent", async () => {
    const job = electricalJob({ jobReference: "NB-DIR-FIX-SENT", deliveryPostalCode: "99998" });
    const first = await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, first.runId);
    expect(view.status).toBe("needs_batch_approval");
    await markSent(first.packageId, view.plan!.proposedRequests[0]!.supplierId);

    await addSupplier("Second Reach Electric (synthetic)", "sid@secondreach.example", ["electrical.wire"]);
    expect(await startSourcingFromTakeoff(store, avery, job, electricalTakeoff(), opts)).toMatchObject({ runId: first.runId, replay: true });
    expect(await countRows("sourcing_runs", "package_id = $1", [first.packageId])).toBe(1);
    expect((await getSourcingRun(avery, first.runId)).status).toBe("needs_batch_approval");
  });
});

describe("unresolved source rows", () => {
  it("pins unresolved source rows until the buyer excludes them on a re-plan", async () => {
    const takeoff = csv("Description,Qty,Unit\nTHHN copper building wire 12 AWG,500,FT\nProblem,unknown,EA\n");
    const job = electricalJob({ jobReference: "NB-ACK-SCOPE" });
    const first = await startSourcingFromTakeoff(store, avery, job, takeoff, opts);
    await drainJobs(JOB_DEFINITIONS);
    const compare = async () => (await previewComparison(avery, first.packageId)).comparison!;
    expect((await compare()).input.unacknowledgedScopeRows).toEqual([3]);
    expect((await compare()).result.sourcingPlan?.notices).toContain("unresolved_scope");

    const amendedJob = { ...job, excludeSourceRows: [3] };
    const amended = await startSourcingFromTakeoff(store, avery, amendedJob, takeoff, opts);
    expect(amended).toMatchObject({ replay: false, supersededRunId: first.runId });
    await drainJobs(JOB_DEFINITIONS);
    expect((await compare()).input.unacknowledgedScopeRows).toBeUndefined();
    expect((await getSourcingRun(avery, amended.runId)).exceptions.some((e) => e.kind === "incomplete_line")).toBe(false);
    const { rows } = await getPool().query(
      `select l.source_row_number, e.edited_by from takeoff_line_edits e
       join takeoff_lines l on l.org_id = e.org_id and l.id = e.takeoff_line_id
       join sourcing_runs r on r.org_id = l.org_id and r.package_revision_id = l.package_revision_id
       where r.id = $1 and e.field = 'selected' and e.new_value = 'false'`,
      [amended.runId],
    );
    expect(rows).toEqual([{ source_row_number: 3, edited_by: avery.userId }]);
    expect(await startSourcingFromTakeoff(store, avery, amendedJob, takeoff, opts)).toMatchObject({ runId: amended.runId, replay: true });
  });


  it("records an exclusion supplied with the first upload and leaves no unresolved scope", async () => {
    const takeoff = csv("Description,Qty,Unit\nTHHN copper building wire 12 AWG,500,FT\nProblem,unknown,EA\n");
    const job = { ...electricalJob({ jobReference: "NB-ACK-SCOPE-FIRST" }), excludeSourceRows: [3] };
    const result = await startSourcingFromTakeoff(store, avery, job, takeoff, opts);
    expect(result).toMatchObject({ replay: false, supersededRunId: null });
    await drainJobs(JOB_DEFINITIONS);
    const { comparison } = await previewComparison(avery, result.packageId);
    expect(comparison!.input.unacknowledgedScopeRows).toBeUndefined();
    expect(comparison!.result.sourcingPlan?.notices ?? []).not.toContain("unresolved_scope");
    const { rows } = await getPool().query(
      `select l.source_row_number, l.selected, e.edited_by from takeoff_line_edits e
       join takeoff_lines l on l.org_id = e.org_id and l.id = e.takeoff_line_id
       join sourcing_runs r on r.org_id = l.org_id and r.package_revision_id = l.package_revision_id
       where r.id = $1 and e.field = 'selected' and e.new_value = 'false'`,
      [result.runId],
    );
    expect(rows).toEqual([{ source_row_number: 3, selected: false, edited_by: avery.userId }]);
    expect(await startSourcingFromTakeoff(store, avery, job, takeoff, opts)).toMatchObject({ runId: result.runId, replay: true });
  });
});

describe("text bounds on whole characters", () => {
  it("plans the rest of the takeoff when a bad quantity has an emoji at the quoted cutoff", async () => {
    const takeoff = csv(`Description,Qty,Unit\nTHHN copper building wire 12 AWG,500,FT\nProblem,${"x".repeat(39)}🔌,EA\n`);
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-EMOJI-QTY" }), takeoff, opts);
    await drainJobs(JOB_DEFINITIONS);
    const view = await getSourcingRun(avery, runId);
    expect(view.status).toBe("needs_batch_approval");
    expect(lot(view, "electrical.wire").lines).toHaveLength(1);
    const problem = view.plan!.exceptions.find((e) => e.kind === "incomplete_line")!;
    expect(problem.message).toContain(`(source value "${"x".repeat(39)}🔌")`);
  });

  it("stores a failed job's error when an emoji sits at the 1,000-character cutoff", async () => {
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-EMOJI-ERR" }), electricalTakeoff(), opts);
    await getPool().query(`update workflow_jobs set max_attempts = 1 where run_id = $1`, [runId]);
    const failing = { ...JOB_DEFINITIONS, plan_sourcing_run: { ...planSourcingRunJob, run: async () => Promise.reject(new Error(`${"x".repeat(998)}🔌 tail`)) } };
    expect(await drainJobs(failing)).toMatchObject({ failed: 1 });
    const { rows } = await getPool().query(`select last_error from workflow_jobs where run_id = $1`, [runId]);
    expect(rows[0].last_error).toBe(`${"x".repeat(998)}🔌…`);
  });
});

describe("directory changes during planning", () => {
  it("plans from one directory version: planning waits for an import in progress", async () => {
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-DIR-LOCK" }), electricalTakeoff(), opts);
    const importer = await getPool().connect();
    try {
      await importer.query("begin");
      await importer.query(`select pg_advisory_xact_lock(hashtext($1))`, [directoryLockKey(avery.orgId)]);
      const draining = drainJobs(JOB_DEFINITIONS);
      await new Promise((r) => setTimeout(r, 300));
      expect((await getSourcingRun(avery, runId)).status).toBe("planning");
      await importer.query("commit");
      expect(await draining).toMatchObject({ succeeded: 1, failed: 0 });
    } finally {
      importer.release();
    }
    expect((await getSourcingRun(avery, runId)).status).toBe("needs_batch_approval");
  });
});

describe("scale", () => {
  it("plans about 100 rows across five categories quickly and deterministically", async () => {
    const { takeoff, directory } = scaleFixture(100);
    await importSupplierDirectory(avery, directory);
    const { runId } = await startSourcingFromTakeoff(store, avery, electricalJob({ jobReference: "NB-SCALE", packageName: "Scale" }), takeoff, opts);
    const started = performance.now();
    await drainJobs(JOB_DEFINITIONS);
    const plannedMs = performance.now() - started;
    const view = await getSourcingRun(avery, runId);
    const scaleLots = view.plan!.lots.filter((l) => l.categoryCode.startsWith("scale."));
    expect(scaleLots.map((l) => [l.categoryCode, l.lines.length, l.invitedCount])).toEqual([
      ["scale.conduit", 20, 3],
      ["scale.devices", 20, 4],
      ["scale.gear", 20, 3],
      ["scale.lighting", 20, 2],
      ["scale.wire", 20, 4],
    ]);
    // The planner is a single deterministic pass with no search, so no search bound applies.
    console.info(`scale fixture: 100 rows, 5 categories, planning job ${plannedMs.toFixed(0)} ms, no search bound`);
    expect(plannedMs).toBeLessThan(5000);
    expect((await replaySourcingRun(avery, runId)).identical).toBe(true);
  });
});
