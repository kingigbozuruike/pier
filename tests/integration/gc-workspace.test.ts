import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { seedSummitWorkspace } from "../../scripts/gc-workspace-demo";
import { closePool, getPool } from "../../src/server/db/pool";
import { exportWorkspaceRegisterCsv } from "../../src/server/gc-intake/workspace-export";
import { loadGcWorkspace, type GcWorkspaceAdapter } from "../../src/server/gc-intake/workspace-read-model";
import { packageCountLine } from "../../src/server/gc-intake/workspace-summary";
import { avery, expectAppError, jordan, sam } from "./helpers";

/** The demonstration project this file seeds, so it can put its own row aside when it finishes. */
const seeded: string[] = [];

afterAll(async () => {
  // Another file approves an email that names the same project, and a second row with that name or job
  // reference is refused by design. Only the rows this file seeded are renamed.
  if (seeded.length) {
    await getPool().query(
      `update projects set name = name || ' (workspace run)', job_reference = null
        where org_id = $1 and id = any($2::uuid[])`, [avery.orgId, seeded]);
  }
});

it("binds the package register, canonical forecast, decision, follow-through and audit into one read model", async () => {
  const projectId = randomUUID();
  seeded.push(projectId);
  expect(await seedSummitWorkspace({ actor: avery, projectId })).toMatchObject({ seeded: true });
  expect(await seedSummitWorkspace({ actor: avery, projectId })).toMatchObject({ seeded: false });
  await closePool();

  const workspace = await loadGcWorkspace(avery, projectId);
  expect(workspace.label).toBe("Canonical project records");
  expect(workspace.transport).toBe("simulated");
  expect(workspace.expiresAt).toBeNull();
  expect(workspace.project).toMatchObject({ name: "Summit Office Development", jobReference: "SUM-104" });
  expect(workspace.packages.map((pkg) => pkg.name)).toEqual(["Structural steel", "Roofing", "Cooling", "Switchgear"]);
  expect(packageCountLine(workspace.packages)).toBe("4 packages: 1 exposed, 1 unknown, 2 not yet interpreted");

  const steel = workspace.packages.find((pkg) => pkg.name === "Structural steel")!;
  expect(steel).toMatchObject({ code: "steel", codeVerified: true, status: "exposed", needByWeek: 48,
    nextAction: "Objective resolved; still 8 weeks past need" });
  expect(steel.baseline!.baseline.originalLeadWeeks.value).toBe(34);
  expect(steel.revisions).toHaveLength(2);
  expect(steel.current!.result).toMatchObject({
    baselineWeek: 50, changeFromPreviousWeeks: 6,
    forecast: { week: 56, weeksBeyondNeed: 8, exposure: "late", classification: "estimate" },
  });
  expect(steel.prior!.result.forecast!.week).toBe(50);
  expect(steel.current!.evidence.leadWeeks).toMatchObject({ state: "found", value: 40 });
  expect(steel.current!.reply.href).toBe(`/gc-intake/replies/${steel.current!.replyId}`);
  expect(steel.current!.sources.map((source) => source.providerSourceId)).toContain("trade-sheet");
  expect(steel.current!.sources.every((source) => /^[a-f0-9]{64}$/.test(source.sha256))).toBe(true);
  expect(steel.current!.acceptedByName).toBe("Avery Chen");

  const roofing = workspace.packages.find((pkg) => pkg.name === "Roofing")!;
  expect(roofing).toMatchObject({ code: "metal_deck", codeVerified: false, status: "unknown", needByWeek: 44 });
  expect(roofing.current!.evidence.leadWeeks).toMatchObject({ state: "found", value: 6 });
  expect(roofing.current!.result.forecast).toBeNull();
  expect(roofing.current!.result.unknowns).toContain("Dependency relationship is unknown");
  expect(roofing.decision).toBeNull();
  expect(roofing.followup).toBeNull();

  for (const name of ["Cooling", "Switchgear"]) {
    const pkg = workspace.packages.find((item) => item.name === name)!;
    expect(pkg).toMatchObject({ code: null, codeVerified: false, status: "not_interpreted", baseline: null, current: null, nextAction: "View source" });
    expect(pkg.needByWeek).toBeNull();
    expect(pkg.clock).toEqual({ returnBy: null, state: "not_requested", daysBeforeReturnBy: null,
      replyReceivedAt: null, request: null, text: "No return-by date recorded" });
    expect(pkg.sourceLabel).toContain("Summit package sheet");
  }

  expect(steel.decision).toMatchObject({
    status: "stale", approvedByName: "Avery Chen",
    payload: { ownerName: "Avery Chen", participant: { email: "estimating@steel-trade.example.invalid" }, attachments: 0 },
  });
  expect(steel.decision!.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(steel.decision!.payload.body).toContain("project week 50");
  expect(steel.decision!.approvedAt).toBeInstanceOf(Date);
  expect(steel.decision!.status).toBe("stale");

  expect(steel.followup).toMatchObject({
    transport: "simulated", state: "closed", status: "provider_accepted",
    closure: { resolution: "resolved", closedByName: "Avery Chen" },
  });
  expect(steel.clock.state).toBe("received");
  expect(steel.clock.request).toBe("followup");
  expect(steel.clock.returnBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(steel.clock.text).toMatch(/^Follow-up: reply received .*(before|after) the return-by date$/);
  expect(roofing.clock).toMatchObject({ returnBy: "2027-01-15", state: "received", request: "inquiry" });
  expect(roofing.clock.text).toMatch(/^Initial inquiry: reply received .* the return-by date$/);
  expect(roofing.followup).toBeNull();
  expect(steel.followup!.forecastRevisionId).toBe(steel.current!.id);
  expect(steel.followup!.replyHref).toBe(`/gc-intake/replies/${steel.current!.replyId}`);
  expect(steel.followup!.providerMessageId).toBeTruthy();

  const events = workspace.audit.map((entry) => entry.eventType);
  expect(events).toEqual(expect.arrayContaining([
    "gc_forecast.baseline_created", "gc_forecast.revision_accepted", "gc_decision.drafted", "gc_decision.approved",
    "gc_followup.queued", "gc_followup.provider_accepted", "gc_followup.closed",
  ]));
  expect(workspace.audit.every((entry) => entry.actorName === "Avery Chen" && entry.occurredAt instanceof Date)).toBe(true);
  expect(steel.audit.map((entry) => entry.eventType)).toEqual(expect.arrayContaining(["gc_decision.approved", "gc_followup.closed"]));

  const csv = exportWorkspaceRegisterCsv(workspace);
  const rows = csv.trimEnd().split("\r\n");
  expect(rows).toHaveLength(5);
  const header = rows[0]!.split(",");
  const cellsFor = (name: string) => rows.find((row) => row.split(",")[1] === name)!.split(",");
  const steelRow = cellsFor("Structural steel");
  expect(steelRow[header.indexOf("status")]).toBe("Exposed");
  expect(steelRow[header.indexOf("package_code")]).toBe("steel");
  expect(steelRow[header.indexOf("code_verified")]).toBe("true");
  expect(steelRow[header.indexOf("assumed_baseline_week")]).toBe("50");
  expect(steelRow[header.indexOf("current_forecast_week")]).toBe("56");
  expect(steelRow[header.indexOf("variance_to_need_weeks")]).toBe("8");
  expect(steelRow[header.indexOf("variance")]).toBe("8 weeks past need");
  expect(steelRow[header.indexOf("basis_certainty")]).toBe("Supplier claims estimate");
  expect(steelRow[header.indexOf("transport")]).toBe("simulated");
  expect(steelRow[header.indexOf("decision_status")]).toBe("stale");
  expect(steelRow[header.indexOf("followup_status")]).toBe("closed");
  expect(steelRow[header.indexOf("closure")]).toBe("resolved");
  expect(steelRow[header.indexOf("reply_id")]).toBe(steel.current!.replyId);
  expect(steelRow[header.indexOf("return_by")]).toBe(steel.clock.returnBy);
  expect(steelRow[header.indexOf("reply_clock")]).toBe(steel.clock.text);
  expect(steelRow[header.indexOf("days_before_return_by")]).toBe(String(steel.clock.daysBeforeReturnBy));
  expect(steelRow[header.indexOf("days_before_return_by")]).not.toContain("'");
  expect(steelRow[header.indexOf("reply_received_at")]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(steelRow[header.indexOf("next_action")]).toBe("Objective resolved; still 8 weeks past need");
  expect(steelRow[header.indexOf("scope")]).toBe("package_dependency_only");
  const roofingRow = cellsFor("Roofing");
  expect(roofingRow[header.indexOf("status")]).toBe("Unknown");
  expect(roofingRow[header.indexOf("package_code")]).toBe("");
  expect(roofingRow[header.indexOf("code_verified")]).toBe("false");
  expect(roofingRow[header.indexOf("current_forecast_week")]).toBe("");
  const coolingRow = cellsFor("Cooling");
  expect(coolingRow[header.indexOf("status")]).toBe("Not interpreted");
  expect(coolingRow[header.indexOf("package_code")]).toBe("");
  expect(coolingRow[header.indexOf("variance")]).toBe("Not interpreted");
  expect(coolingRow[header.indexOf("return_by")]).toBe("");
  expect(coolingRow[header.indexOf("reply_clock")]).toBe("No return-by date recorded");
  expect(coolingRow[header.indexOf("days_before_return_by")]).toBe("");

  await expectAppError(loadGcWorkspace(sam, projectId), "not_found");
  await expectAppError(loadGcWorkspace(jordan, projectId), "not_found");

  const adapter: GcWorkspaceAdapter = {
    label: "Later live adapter", transport: "live",
    load: async (_actor, id) => ({ label: "Later live adapter", transport: "live",
      project: { id, name: "Summit Office Development", jobReference: null }, packages: [], audit: [],
      expiresAt: new Date(Date.now() + 3_600_000), asOf: new Date() }),
  };
  expect(await loadGcWorkspace(avery, projectId, adapter)).toMatchObject({ label: "Later live adapter", transport: "live", packages: [] });
});
