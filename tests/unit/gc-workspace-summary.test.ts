import { describe, expect, it } from "vitest";
import {
  needsAttention, nextAction, packageCountLine, packageStatus, sortPackages, type GcPackageStatus,
} from "../../src/server/gc-intake/workspace-summary";

const now = new Date("2027-01-10T00:00:00Z");
const status = (input: Partial<Parameters<typeof packageStatus>[0]>) => packageStatus({
  hasBaseline: true, forecast: { week: 56, weeksBeyondNeed: 8 }, dependency: "sequential", expiresAt: null, now, ...input,
});

describe("GC workspace register states", () => {
  it("never substitutes a date for a missing forecast and marks uninterpreted packages", () => {
    expect(status({ hasBaseline: false })).toBe("not_interpreted");
    expect(status({ forecast: null })).toBe("unknown");
    expect(status({ dependency: "unknown" })).toBe("unknown");
    expect(status({ forecast: { week: 48, weeksBeyondNeed: 0 } })).toBe("on_time");
    expect(status({})).toBe("exposed");
    expect(status({ dependency: "overlap" })).toBe("conditional");
    expect(status({ expiresAt: new Date("2027-01-09T00:00:00Z") })).toBe("expired");
  });

  it("sorts exposed, unknown, conditional, on time and only then uninterpreted", () => {
    const packages: { name: string; status: GcPackageStatus; needByWeek: number | null }[] = [
      { name: "Switchgear", status: "not_interpreted", needByWeek: null },
      { name: "Roofing", status: "unknown", needByWeek: 44 },
      { name: "Cooling", status: "not_interpreted", needByWeek: null },
      { name: "Structural steel", status: "exposed", needByWeek: 48 },
      { name: "Glazing", status: "on_time", needByWeek: 30 },
      { name: "Elevators", status: "conditional", needByWeek: 40 },
    ];
    expect(sortPackages(packages).map((pkg) => pkg.name)).toEqual(
      ["Structural steel", "Roofing", "Elevators", "Glazing", "Cooling", "Switchgear"]);
  });

  it("counts every package state so an uninterpreted package cannot be dropped", () => {
    expect(packageCountLine([
      { status: "exposed" }, { status: "unknown" }, { status: "not_interpreted" }, { status: "not_interpreted" },
    ])).toBe("4 packages: 1 exposed, 1 unknown, 2 not yet interpreted");
    expect(packageCountLine([{ status: "exposed" }])).toBe("1 package: 1 exposed");
    expect(packageCountLine([])).toBe("No packages in the register");
  });

  it("names the next action from the recorded state, never from a missing forecast", () => {
    expect(nextAction({ status: "not_interpreted", decision: null, followup: null })).toBe("View source");
    expect(nextAction({ status: "unknown", decision: null, followup: null })).toBe("Provide the missing dependency fact");
    expect(nextAction({ status: "exposed", decision: "draft", followup: null })).toBe("Approve or revise the decision");
    expect(nextAction({ status: "exposed", decision: "stale", followup: null })).toBe("Re-draft the decision against current evidence");
    expect(nextAction({ status: "exposed", decision: "approved", followup: null })).toBe("Queue the approved follow-up");
    expect(nextAction({ status: "exposed", decision: "draft", followup: "not_sent" })).toBe("Approve or revise the decision");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "not_sent" })).toBe("Dispatch the approved follow-up");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "awaiting_reply" })).toBe("Await the counterpart reply");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "open_send_failed_or_uncertain" })).toBe("Resolve the delivery outcome");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "reply_matched_forecast_unreviewed" })).toBe("Accept the reply into the forecast");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "ready_to_close" })).toBe("Close with the matched evidence");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "closed", weeksBeyondNeed: 8 })).toBe("Objective resolved; still 8 weeks past need");
    expect(nextAction({ status: "on_time", decision: "approved", followup: "closed", weeksBeyondNeed: 0 })).toBe("Objective resolved; on or before need");
    expect(nextAction({ status: "exposed", decision: "approved", followup: "closed", weeksBeyondNeed: 8,
      closureResolution: "unresolved" })).toBe("Closed unresolved; objective still open");
    expect(nextAction({ status: "on_time", decision: "approved", followup: "closed", weeksBeyondNeed: 0,
      closureResolution: "unresolved" })).toBe("Closed unresolved; objective still open");
    expect(needsAttention({ status: "on_time", decision: "approved", followup: "closed" })).toBe(false);
    expect(nextAction({ status: "expired", decision: null, followup: null })).toBe("Source evidence expired");
  });

  it("flags attention for exposure and open human actions only", () => {
    expect(needsAttention({ status: "exposed", decision: null, followup: null })).toBe(true);
    expect(needsAttention({ status: "unknown", decision: null, followup: null })).toBe(true);
    expect(needsAttention({ status: "expired", decision: null, followup: null })).toBe(true);
    expect(needsAttention({ status: "on_time", decision: "draft", followup: null })).toBe(true);
    expect(needsAttention({ status: "on_time", decision: "approved", followup: "ready_to_close" })).toBe(true);
    expect(needsAttention({ status: "on_time", decision: "approved", followup: "closed" })).toBe(false);
    expect(needsAttention({ status: "not_interpreted", decision: null, followup: null })).toBe(false);
  });
});
