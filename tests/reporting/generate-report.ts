import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type ReportStatus = "PASS" | "FAIL" | "INCOMPLETE";

export interface ReportCheck {
  case_id: string;
  outcome: "PASS" | "FAIL" | "BLOCKED" | "NOT_APPLICABLE";
  reason: string;
  observed_count?: number | null;
  expected_count?: number | null;
  sample_ids?: string[];
}

export interface ReportInput {
  runId: string;
  startedAt: string;
  endedAt: string;
  profile: string;
  stage: string;
  config: Record<string, unknown>;
  checks: ReportCheck[];
  limitations: string[];
  notApplicable?: string[];
  failures: Array<Record<string, unknown>>;
  orderOutcomes?: Array<{ order_id: string; last_observed_outcome: string }>;
  k6Summary?: unknown;
  k6Log?: string;
  gitCommit?: string | null;
}

interface K6Summary {
  metrics?: Record<string, { values?: Record<string, number | undefined> }>;
}

export async function generateReport(
  reportDirectory: string,
  input: ReportInput,
): Promise<ReportStatus> {
  await mkdir(reportDirectory, { recursive: true });
  const failed = input.checks.some((check) => check.outcome === "FAIL");
  const blocked = input.checks.some((check) => check.outcome === "BLOCKED");
  const k6Candidate = input.k6Summary as K6Summary | undefined;
  const hasLoadSamples =
    (k6Candidate?.metrics?.["http_req_duration"]?.values?.["count"] ?? 0) > 0;
  const missingLoadEvidence =
    (input.stage === "load" || input.stage === "full") && !hasLoadSamples;
  const status: ReportStatus = failed
    ? "FAIL"
    : blocked || input.limitations.length > 0 || missingLoadEvidence
      ? "INCOMPLETE"
      : "PASS";
  const k6 = (input.k6Summary ?? null) as K6Summary | null;
  const metric = (name: string, key: string): number | null => {
    const value = k6?.metrics?.[name]?.values?.[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const summary = {
    schema_version: 1,
    run_id: input.runId,
    status,
    started_at: input.startedAt,
    ended_at: input.endedAt,
    profile: input.profile,
    stage: input.stage,
    git_commit: input.gitCommit ?? null,
    config: input.config,
    metrics: {
      http_requests: metric("http_reqs", "count"),
      request_rate_per_second: metric("http_reqs", "rate"),
      http_failure_rate: metric("http_req_failed", "rate"),
      dropped_iterations: metric("dropped_iterations", "count"),
      max_virtual_users: metric("vus", "max"),
      request_latency_ms: {
        p50: metric("http_req_duration", "p(50)"),
        p95: metric("http_req_duration", "p(95)"),
        p99: metric("http_req_duration", "p(99)"),
        samples: metric("http_req_duration", "count"),
      },
      logical_order_attempts: metric("logical_order_attempts", "count"),
      orders_created: metric("logical_orders_created", "count"),
      webhook_succeeded: metric("logical_orders_webhook_succeeded", "count"),
      orders_ready: metric("logical_orders_ready", "count"),
      orders_assigned: metric("logical_orders_assigned", "count"),
      orders_delivered: metric("logical_orders_delivered", "count"),
      expected_offer_expiry: metric("expected_offer_expiry", "count"),
    },
    thresholds: {
      request_p95_ms: 300,
      unexpected_http_error_rate: 0.005,
      critical_integrity_violations: 0,
    },
    checks: input.checks,
    limitations: input.limitations,
    not_applicable: input.notApplicable ?? [],
    failures: input.failures,
  };

  await writeJson(join(reportDirectory, "summary.json"), summary);
  await writeJson(join(reportDirectory, "config.redacted.json"), input.config);
  await writeJson(join(reportDirectory, "checks.json"), input.checks);
  await writeJson(join(reportDirectory, "failures.json"), input.failures);
  await writeJson(
    join(reportDirectory, "k6-summary.json"),
    input.k6Summary ?? null,
  );
  await writeFile(
    join(reportDirectory, "k6-output.log"),
    redact(input.k6Log ?? ""),
    "utf8",
  );
  const latencyRows: unknown[][] = [
    [
      "all",
      summary.metrics.request_latency_ms.samples,
      summary.metrics.request_latency_ms.p50,
      summary.metrics.request_latency_ms.p95,
      summary.metrics.request_latency_ms.p99,
    ],
  ];
  for (const [name, value] of Object.entries(k6?.metrics ?? {})) {
    if (!name.startsWith("http_req_duration{") || !value.values) continue;
    const route = name.match(/route:([^,}]+)/)?.[1] ?? name;
    latencyRows.push([
      route,
      value.values["count"] ?? null,
      value.values["p(50)"] ?? null,
      value.values["p(95)"] ?? null,
      value.values["p(99)"] ?? null,
    ]);
  }
  await writeCsv(
    join(reportDirectory, "api-latency.csv"),
    ["route", "samples", "p50_ms", "p95_ms", "p99_ms"],
    latencyRows,
  );
  const throughputBuckets = new Map<
    string,
    { orders: number; requests: number }
  >();
  for (const [name, value] of Object.entries(k6?.metrics ?? {})) {
    const bucket = name.match(
      /(?:logical_order_attempts|http_request_events)\{bucket:([^,}]+)\}/,
    )?.[1];
    if (!bucket) continue;
    const current = throughputBuckets.get(bucket) ?? {
      orders: 0,
      requests: 0,
    };
    const count = value.values?.["count"] ?? 0;
    if (name.startsWith("logical_order_attempts")) current.orders = count;
    else current.requests = count;
    throughputBuckets.set(bucket, current);
  }
  await writeCsv(
    join(reportDirectory, "throughput.csv"),
    [
      "window_start_epoch_seconds",
      "logical_order_attempts",
      "http_requests",
      "logical_attempts_per_second",
      "http_requests_per_second",
    ],
    [
      ...[...throughputBuckets.entries()]
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([bucket, counts]) => [
          bucket,
          counts.orders,
          counts.requests,
          counts.orders / 10,
          counts.requests / 10,
        ]),
    ],
  );
  await writeCsv(
    join(reportDirectory, "order-outcomes.csv"),
    ["order_id", "last_observed_outcome"],
    [
      ...(input.orderOutcomes ?? []).map((outcome) => [
        outcome.order_id,
        outcome.last_observed_outcome,
      ]),
    ],
  );
  await writeCsv(
    join(reportDirectory, "dispatch.csv"),
    ["metric", "count", "availability"],
    [
      ["assigned", summary.metrics.orders_assigned, "API-observed"],
      [
        "delivered",
        summary.metrics.orders_delivered,
        "API-observed; no SQL audit",
      ],
      [
        "expected_offer_expiry",
        summary.metrics.expected_offer_expiry,
        "expected business race",
      ],
    ],
  );
  await writeCsv(
    join(reportDirectory, "payments.csv"),
    ["outcome", "count", "availability"],
    [
      [
        "webhook_succeeded",
        summary.metrics.webhook_succeeded,
        "test webhook; not provider checkout",
      ],
    ],
  );
  await writeFile(
    join(reportDirectory, "report.html"),
    renderHtml(summary),
    "utf8",
  );
  return status;
}

export async function loadSavedK6Summary(
  filePath: string,
): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeCsv(
  filePath: string,
  headers: string[],
  rows: unknown[][],
): Promise<void> {
  const contents = [
    headers.map(csvCell).join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ].join("\n");
  await writeFile(filePath, `${contents}\n`, "utf8");
}

function redact(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(
      /(authorization|x-signature|password|token|secret)(["'\s:=]+)[^\s"',}]+/gi,
      "$1$2[REDACTED]",
    );
}

function renderHtml(summary: {
  run_id: string;
  status: ReportStatus;
  started_at: string;
  ended_at: string;
  profile: string;
  stage: string;
  config: Record<string, unknown>;
  metrics: Record<string, unknown>;
  thresholds: Record<string, unknown>;
  checks: ReportCheck[];
  limitations: string[];
  not_applicable: string[];
}): string {
  const checks = summary.checks
    .map(
      (check) =>
        `<tr><td>${escapeHtml(check.case_id)}</td><td>${escapeHtml(check.outcome)}</td><td>${escapeHtml(check.reason)}</td></tr>`,
    )
    .join("");
  const limitations = summary.limitations
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join("");
  const metrics = escapeHtml(JSON.stringify(summary.metrics, null, 2));
  const latency = summary.metrics["request_latency_ms"] as
    | { p50: number | null; p95: number | null; p99: number | null }
    | undefined;
  const bars = [
    ["p50", latency?.p50],
    ["p95", latency?.p95],
    ["p99", latency?.p99],
  ]
    .map(([label, value], index) => {
      const numeric = typeof value === "number" ? value : 0;
      const width = numeric === 0 ? 0 : Math.max(2, Math.min(640, numeric * 2));
      return `<text x="0" y="${20 + index * 30}">${escapeHtml(label)}</text><rect x="45" y="${8 + index * 30}" width="${width}" height="18" fill="#367b58"></rect><text x="${55 + width}" y="${22 + index * 30}">${escapeHtml(value ?? "unavailable")} ms</text>`;
    })
    .join("");
  const thresholds = escapeHtml(JSON.stringify(summary.thresholds, null, 2));
  const notApplicable = summary.not_applicable
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tomato Live test report ${escapeHtml(summary.run_id)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#18212b}
.badge{display:inline-block;padding:.2rem .7rem;border-radius:1rem;background:#eee;font-weight:700}
.FAIL{background:#ffd9d9;color:#8b1010}.INCOMPLETE{background:#fff0c2;color:#674900}.PASS{background:#d9f5df;color:#145a22}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccd2d8;padding:.5rem;text-align:left}
pre{overflow:auto;background:#f5f7f9;padding:1rem}section{margin:2rem 0}
</style>
<h1>Tomato Live test report</h1>
<p><span class="badge ${escapeHtml(summary.status)}">${escapeHtml(summary.status)}</span>
Run ${escapeHtml(summary.run_id)}</p>
<p>Profile: ${escapeHtml(summary.profile)}; stage: ${escapeHtml(summary.stage)}<br>
Started: ${escapeHtml(summary.started_at)}<br>Ended: ${escapeHtml(summary.ended_at)}</p>
<section><h2>Redacted environment and workload</h2><pre>${escapeHtml(JSON.stringify(summary.config, null, 2))}</pre></section>
<section><h2>Measured metrics</h2><pre>${metrics}</pre>
<svg role="img" aria-label="Request latency percentiles in milliseconds" width="760" height="100" viewBox="0 0 760 100">${bars}</svg>
<h3>Configured thresholds</h3><pre>${thresholds}</pre></section>
<section><h2>Checks</h2><table><thead><tr><th>Case</th><th>Outcome</th><th>Evidence</th></tr></thead><tbody>${checks}</tbody></table></section>
<section><h2>Not applicable</h2><ul>${notApplicable}</ul></section>
<section><h2>Coverage limitations</h2><ul>${limitations}</ul></section>
<p>Unavailable values are null/blank, not zero.</p>
</html>`;
}
