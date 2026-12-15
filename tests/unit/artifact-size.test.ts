import { describe, expect, it } from "vitest";
import { fileSizeError, TAKEOFF_MAX_BYTES } from "../../src/server/artifacts/size";

describe("takeoff upload size", () => {
  it("allows exactly 2 MiB", () => {
    expect(fileSizeError(2 * 1024 * 1024, TAKEOFF_MAX_BYTES)).toBeUndefined();
  });

  it.each([2 * 1024 * 1024 + 1, 13 * 1024 * 1024, 50 * 1024 * 1024])(
    "rejects a %i-byte file with the same field error",
    (size) => {
      expect(fileSizeError(size, TAKEOFF_MAX_BYTES)).toBe("The file is larger than the 2 MB limit");
    },
  );
});
