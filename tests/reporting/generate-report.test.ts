import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { csvCell, escapeHtml, generateReport } from "./generate-report.js";

describe("offline report generation", () => {
  it("escapes HTML and spreadsheet formula cells", () => {
    expect(escapeHtml(`<script>"x"</script>`)).toBe(
      "&lt;script&gt;&quot;x&quot;&lt;/script&gt;",
    );
    expect(csvCell("=1+1")).toBe('"\'=1+1"');
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });

  it("exports consistent offline artifacts and marks coverage gaps incomplete", async () => {
    const directory = await mkdtemp(resolve("tests/.report-test-"));
    try {
      const status = await generateReport(directory, {
        runId: "unit-report",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:01.000Z",
        profile: "smoke",
        stage: "load",
        config: { database: "tomato_test_example" },
        checks: [
          {
            case_id: "DB01",
            outcome: "PASS",
            reason: "orders present",
            observed_count: 1,
            expected_count: 1,
          },
        ],
        limitations: ["Catalog browsing is not implemented"],
        notApplicable: [
          "External checkout is outside the webhook-only backend contract",
        ],
        failures: [],
        k6Summary: {
          metrics: {
            http_reqs: { values: { count: 20, rate: 2 } },
            http_req_duration: {
              values: { count: 20, "p(50)": 30, "p(95)": 80, "p(99)": 90 },
            },
            "logical_order_attempts{bucket:100}": {
              values: { count: 10 },
            },
            "http_request_events{bucket:100}": {
              values: { count: 42 },
            },
          },
        },
      });
      expect(status).toBe("INCOMPLETE");
      const summary = JSON.parse(
        await readFile(join(directory, "summary.json"), "utf8"),
      ) as {
        metrics: { http_requests: number; request_latency_ms: { p95: number } };
      };
      expect(summary.metrics).toMatchObject({
        http_requests: 20,
        request_latency_ms: { p95: 80 },
      });
      const html = await readFile(join(directory, "report.html"), "utf8");
      expect(html).toContain(
        "External checkout is outside the webhook-only backend contract",
      );
      expect(html).not.toContain("https://");
      expect(await readFile(join(directory, "payments.csv"), "utf8")).toContain(
        "not provider checkout",
      );
      expect(
        await readFile(join(directory, "api-latency.csv"), "utf8"),
      ).toContain("p95_ms");
      const throughput = await readFile(
        join(directory, "throughput.csv"),
        "utf8",
      );
      expect(throughput).toContain('"100","10","42","1","4.2"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns FAIL for a failed critical check", async () => {
    const directory = await mkdtemp(resolve("tests/.report-test-"));
    try {
      const status = await generateReport(directory, {
        runId: "unit-failure",
        startedAt: "2026-01-01T00:00:00.000Z",
        endedAt: "2026-01-01T00:00:01.000Z",
        profile: "smoke",
        stage: "concurrency",
        config: {},
        checks: [
          { case_id: "DB03", outcome: "FAIL", reason: "capacity violated" },
        ],
        limitations: [],
        failures: [{ case_id: "DB03" }],
      });
      expect(status).toBe("FAIL");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
