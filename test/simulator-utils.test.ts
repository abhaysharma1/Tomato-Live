import { describe, expect, it } from "vitest";
import {
  boundedNumber,
  percentile,
  positiveInteger,
} from "../scripts/simulator-utils.js";

describe("simulator configuration and metrics", () => {
  it("uses defaults and rejects invalid integer settings", () => {
    expect(positiveInteger(undefined, 200)).toBe(200);
    expect(positiveInteger("100", 200)).toBe(100);
    expect(() => positiveInteger("0", 200)).toThrow();
    expect(() => positiveInteger("2.5", 200)).toThrow();
  });

  it("bounds scenario percentages", () => {
    expect(boundedNumber("90", 0, 0, 100)).toBe(90);
    expect(() => boundedNumber("101", 0, 0, 100)).toThrow();
  });

  it("reports nearest-rank latency percentiles", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5], 0.99)).toBe(5);
  });
});
