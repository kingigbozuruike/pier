import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { startSourcingFromTakeoff } from "../../src/server/sourcing/service";
import { getRunWorkspace, recordTouchpoint } from "../../src/server/sourcing/workspace";
import { electricalJob, electricalTakeoff, FIXTURE_TODAY } from "../fixtures/sourcing/harness";
import { avery, jordan, sam, tempStore } from "./helpers";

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
