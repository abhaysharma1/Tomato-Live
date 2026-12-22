import { describe, expect, it } from "vitest";
import { countCheck } from "./database-checks.js";

describe("database audit result evaluation", () => {
  it("passes an invariant with the expected observed count", () => {
    expect(
      countCheck(
        "DB02",
        { count: "0", sample_ids: [] },
        0,
        "no duplicate assignments",
      ),
    ).toMatchObject({ outcome: "PASS", observed_count: 0 });
  });

  it("fails a deliberate invariant violation and retains bounded IDs", () => {
    const result = countCheck(
      "DB02",
      { count: "2", sample_ids: ["order-a", "order-b"] },
      0,
      "no duplicate assignments",
    );
    expect(result).toMatchObject({
      outcome: "FAIL",
      observed_count: 2,
      expected_count: 0,
      sample_ids: ["order-a", "order-b"],
    });
  });

  it("marks malformed results blocked rather than treating them as zero", () => {
    expect(countCheck("DB01", undefined, 0, "orders exist").outcome).toBe(
      "BLOCKED",
    );
  });
});
