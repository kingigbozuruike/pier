import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closePool, getPool } from "../../src/server/db/pool";
import { SyntheticMailAdapter } from "../../src/server/mail/synthetic";
import { configureSourcingMailbox } from "../../src/server/sourcing/approval";
import { runSourcingWorkerCycle } from "../../src/server/sourcing/worker";
import { openSyntheticRecommendationRun } from "../fixtures/sourcing/auto-recommendation";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getRunWorkspace, recordTouchpoint } from "../../src/server/sourcing/workspace";
import { electricalDirectory, electricalJob, electricalTakeoff, FIXTURE_TODAY } from "../fixtures/sourcing/harness";
import { importSupplierDirectory } from "../../src/server/sourcing/directory";
import { avery, jordan, sam, tempStore } from "./helpers";

afterAll(closePool);

describe("human sourcing replay", () => {
  it("records timing honestly and idempotently, with project and tenant isolation", async () => {
    const { runId } = await startSourcingFromTakeoff(await tempStore(), avery, electricalJob({ jobReference: `REPLAY-${randomUUID()}` }), electricalTakeoff(), { today: FIXTURE_TODAY });
    const id = randomUUID();
    await recordTouchpoint(avery, runId, "upload", id, "1234");
    await recordTouchpoint(avery, runId, "upload", id, "9999");
    await recordTouchpoint(avery, runId, "upload", randomUUID(), "");
    await recordTouchpoint(avery, runId, "upload", randomUUID(), "9999999999999");
    const replay = await getRunWorkspace(avery, runId);
    expect(replay.touchpoints.map((t) => t.active_ms)).toEqual([1234, null, null]);
    await expect(getRunWorkspace(sam, runId)).rejects.toMatchObject({ code: "not_found" });
    await expect(getRunWorkspace(jordan, runId)).rejects.toMatchObject({ code: "not_found" });
    await expect(recordTouchpoint(sam, runId, "upload", randomUUID(), "10")).rejects.toMatchObject({ code: "not_found" });
    await expect(recordTouchpoint(avery, runId, "recommendation_review", randomUUID(), "10")).rejects.toMatchObject({ code: "validation" });
  });
});

describe("finishing a recommendation review", () => {
  it("is pinned to the displayed version and refused for a superseded one", async () => {
    const store = await tempStore();
    const adapter = new SyntheticMailAdapter();
    const base = new Date();
    const cycle = () => runSourcingWorkerCycle({ store, adapter, clock: () => base });
    const mailboxConfig = { address: `review-pin-${randomUUID()}@buyer.example`, displayName: "Review pin", enabled: true };
    await importSupplierDirectory(avery, electricalDirectory());
    const mailbox = await configureSourcingMailbox(avery, mailboxConfig);
    try {
      const run = await openSyntheticRecommendationRun({ actor: avery, store, mailbox, cycle, jobReference: `REVIEW-PIN-${randomUUID()}`, now: base, dueInDays: 6 });
      adapter.pushInbound(mailbox, run.quote(run.sent[0]!, 5));
      adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 50));
      await cycle();
      const [v1] = (await getRunWorkspace(avery, run.runId)).run.recommendations;
      adapter.pushInbound(mailbox, run.quote(run.sent[1]!, 4, new Date(base.getTime() + 1000)));
      await cycle();
      const { run: view } = await getRunWorkspace(avery, run.runId);
      expect(view.recommendations.map((r) => r.versionNo)).toEqual([1, 2]);
      const v2 = view.recommendations[1]!;
      await expect(recordTouchpoint(avery, run.runId, "recommendation_review", randomUUID(), "10", v1!.id)).rejects.toMatchObject({ code: "conflict" });
      await expect(recordTouchpoint(avery, run.runId, "recommendation_review", randomUUID(), "10")).rejects.toMatchObject({ code: "validation" });
      await recordTouchpoint(avery, run.runId, "recommendation_review", randomUUID(), "10", v2.id);
      const { rows } = await getPool().query(
        "select recommendation_id from sourcing_human_touchpoints where run_id = $1 and kind = 'recommendation_review'", [run.runId]);
      expect(rows).toEqual([{ recommendation_id: v2.id }]);
    } finally {
      await configureSourcingMailbox(avery, { ...mailboxConfig, id: mailbox.id, enabled: false });
    }
  });
});
