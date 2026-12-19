import { expect, it } from "vitest";
import { interpretNotice } from "../../src/components/gc-intake/live-replies";

it("the metered record step states its cost and that nothing is sent", () => {
  expect(interpretNotice(4_250_000)).toBe(
    "Recording interprets this reply once against the pilot ledger — $6 cap, $4.25 left. "
    + "It reads the reply text and sends nothing.",
  );
  expect(interpretNotice(0)).toContain("$0.00 left");
  expect(interpretNotice(null)).toBe(
    "Recording interprets this reply once against the pilot ledger. It reads the reply text and sends nothing.",
  );
});
