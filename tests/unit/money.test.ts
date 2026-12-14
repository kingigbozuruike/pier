import { describe, expect, it } from "vitest";
import { decimalsEqual, extend, isPlainDecimal, multiply, sumMoney } from "../../src/server/money";

describe("money", () => {
  it("accepts only plain non-negative decimals with up to six fractional digits", () => {
    for (const ok of ["0", "12", "12.5", "0.000001", "999999999999.999999"]) expect(isPlainDecimal(ok)).toBe(true);
    for (const bad of ["", "-1", "1e3", "1,200", "1.", ".5", "1.0000001", "$4", " 4", "NaN", "Infinity"]) {
      expect(isPlainDecimal(bad)).toBe(false);
    }
  });

  it("extends and rounds half-up once, without float error", () => {
    expect(extend("3", "0.335", "USD")).toBe("1.01"); // 1.005 exactly
    expect(extend("1.15", "1.3", "USD")).toBe("1.50"); // 1.495; binary floats give 1.49
    expect(extend("1200", "0.874999", "USD")).toBe("1050.00");
    expect(extend("999999999999.999999", "999999999999.999999", "USD")).toBe("999999999999999998000000.00");
  });

  it("sums at minor units and compares by value", () => {
    expect(sumMoney(["0.10", "0.20", "-0.05"], "USD")).toBe("0.25");
    expect(decimalsEqual("1050", "1050.000000")).toBe(true);
    expect(multiply("4", "12.5")).toBe("50");
  });
});
