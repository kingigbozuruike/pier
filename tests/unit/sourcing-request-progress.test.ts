import { describe, expect, it } from "vitest";
import { requestState, summarizeRequests } from "../../src/server/sourcing/request-progress";

describe("approved request progress", () => {
  it("never counts a failed, bounced or uncertain send as a reply", () => {
    expect(requestState({ status: "failed", reply_status: "failed" })).toBe("send_failed");
    expect(requestState({ status: "bounced", reply_status: "bounced" })).toBe("send_failed");
    expect(requestState({ status: "uncertain", reply_status: "uncertain" })).toBe("send_uncertain");
    expect(requestState({ status: "queued", reply_status: "awaiting_reply" })).toBe("waiting");
    expect(requestState({ status: "provider_accepted", reply_status: "awaiting_reply" })).toBe("waiting");
    expect(requestState({ status: "provider_accepted", reply_status: "overdue" })).toBe("overdue");
    for (const reply of ["quote_received", "no_bid", "needs_review"]) {
      expect(requestState({ status: "replied", reply_status: reply })).toBe("replied");
    }
  });

  it("summarizes replies, waiting requests and send problems separately", () => {
    const summary = summarizeRequests([
      { status: "replied", reply_status: "quote_received" },
      { status: "replied", reply_status: "no_bid" },
      { status: "failed", reply_status: "failed" },
      { status: "uncertain", reply_status: "uncertain" },
      { status: "provider_accepted", reply_status: "awaiting_reply" },
    ]);
    expect(summary).toMatchObject({ total: 5, replied: 2, waiting: 1, overdue: 0 });
    expect(summary.sendProblems.map((p) => p.state)).toEqual(["send_failed", "send_uncertain"]);
  });
});
