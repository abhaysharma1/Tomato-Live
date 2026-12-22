import "dotenv/config";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { readTestConfig, type TestProfile } from "./config.js";
import {
  generateReport,
  loadSavedK6Summary,
  type ReportCheck,
  type ReportInput,
} from "./reporting/generate-report.js";
import { auditRun } from "./verification/database-checks.js";

type Stage = "full" | "e2e" | "concurrency" | "load";
const limitations = [
  "The backend has no catalog/menu/address browsing; the tested lifecycle starts at the supported order API.",
  "No restaurant inbox/rejection or refund-provider flow is implemented.",
  "k6 workload omits SSE streaming assertions; realtime is covered only by the opt-in lifecycle test.",
  "Current eval actor limits cap setup at 100 riders, 50 restaurants and 100 customers.",
  "No external evaluator, deployment, or production-capacity claim is made.",
];
const notApplicable = [
  "External payment-provider checkout/sandbox: the intended backend contract is a signed payment webhook, which the suite exercises.",
];

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.reportRunId) {
    await rebuildSavedReport(args.reportRunId);
    return;
  }

  const runId = `${new Date().toISOString().replaceAll(/[^0-9TZ]/g, "-")}-${randomUUID().slice(0, 8)}`;
  let profile: TestProfile = args.profile ?? "smoke";
  const seed = args.seed ?? Number(process.env["TEST_SEED"] ?? 42);
  let config: ReturnType<typeof readTestConfig> | undefined;
  let configError: unknown;
  try {
    config = readTestConfig({
      ...process.env,
      TEST_PROFILE: profile,
      TEST_SEED: String(seed),
    });
    profile = config.profile;
  } catch (error) {
    configError = error;
  }
  const reportDirectory = join(
    config?.reportsDir ?? resolve("tests/reports"),
    runId,
  );
  await mkdir(reportDirectory, { recursive: true });
  const startedAt = new Date().toISOString();
  const checks: ReportCheck[] = [];
  const failures: Array<Record<string, unknown>> = [];
  let orderOutcomes: Array<{
    order_id: string;
    last_observed_outcome: string;
  }> = [];
  let k6Summary: unknown;
  let k6Log = "";
  const stage = args.stage ?? "full";
  try {
    if (configError) throw configError;
    if (!config) throw new Error("Test configuration is unavailable");
    await preflight(config);
    checks.push({
      case_id: "PREFLIGHT",
      outcome: "PASS",
      reason:
        "Loopback API, test database, read-only audit role and Redis dependencies verified",
    });
    if (stage === "full" || stage === "e2e") {
      const result = runCommand(
        "corepack",
        [
          "pnpm",
          "exec",
          "vitest",
          "run",
          "tests/e2e/lifecycle.test.ts",
          "--maxWorkers=1",
        ],
        {
          ...process.env,
          TEST_RUN_LIVE_E2E: "true",
          TEST_DATABASE_URL: config.databaseUrl,
          TEST_API_BASE_URL: config.apiBaseUrl,
          TEST_TARGET_ACK: "disposable-local",
        },
      );
      k6Log += result.output;
      checks.push({
        case_id: "F_LIFECYCLE",
        outcome: result.status === 0 ? "PASS" : "FAIL",
        reason:
          result.status === 0
            ? "Opt-in actual API lifecycle test completed"
            : `Lifecycle test process exited ${String(result.status)}`,
      });
      if (result.status !== 0) {
        failures.push({ case_id: "F_LIFECYCLE", exit_code: result.status });
        if (stage === "full")
          throw new Error("Functional gate failed; load skipped");
      }
    }
    if (stage === "full" || stage === "concurrency") {
      if (!config.fixtureDatabaseUrl) {
        checks.push({
          case_id: "C_RACES",
          outcome: "BLOCKED",
          reason:
            "TEST_FIXTURE_DATABASE_URL is required for writable isolated integration-test fixtures",
        });
        if (stage === "full")
          throw new Error("Concurrency gate blocked; load skipped");
      } else {
        const result = runCommand(
          "corepack",
          [
            "pnpm",
            "exec",
            "vitest",
            "run",
            "test/integration/orders.test.ts",
            "test/integration/dispatch.test.ts",
            "test/integration/payments.test.ts",
            "test/integration/locations.test.ts",
            "--maxWorkers=1",
          ],
          {
            ...process.env,
            TEST_DATABASE_URL: config.fixtureDatabaseUrl,
            TEST_REDIS_URL: config.redisUrl,
          },
        );
        k6Log += result.output;
        checks.push({
          case_id: "C_RACES",
          outcome: result.status === 0 ? "PASS" : "FAIL",
          reason:
            result.status === 0
              ? "Existing PostgreSQL/Redis race suites passed on fixture target"
              : `Concurrency suite exited ${String(result.status)}`,
        });
        if (result.status !== 0) {
          failures.push({ case_id: "C_RACES", exit_code: result.status });
          if (stage === "full")
            throw new Error("Concurrency gate failed; load skipped");
        }
      }
    }
    if (stage === "full" || stage === "load") {
      const authorization =
        profile === "smoke" || process.env["TEST_LOAD_AUTHORIZED"] === "true";
      if (!authorization) {
        checks.push({
          case_id: "LOAD_AUTHORIZATION",
          outcome: "BLOCKED",
          reason: "Set TEST_LOAD_AUTHORIZED=true for normal/peak local load",
        });
        throw new Error("Load authorization missing");
      }
      const k6 = findK6();
      if (!k6) {
        checks.push({
          case_id: "LOAD_K6",
          outcome: "BLOCKED",
          reason: "k6 is not installed or not available on PATH",
        });
        throw new Error("k6 is required for the load stage");
      }
      const settings = loadSettings(profile);
      const result = runCommand(
        k6,
        [
          "run",
          "--env",
          `TEST_API_BASE_URL=${config.apiBaseUrl}`,
          "--env",
          `TEST_SEED=${seed}`,
          "--env",
          `TEST_WEBHOOK_SECRET=${config.webhookSecret}`,
          "--env",
          `TEST_ORDER_RATE=${settings.rate}`,
          "--env",
          `TEST_CUSTOMER_VUS=${settings.customers}`,
          "--env",
          `TEST_ONLINE_RIDERS=${settings.riders}`,
          "--env",
          `TEST_LOAD_DURATION=${settings.duration}`,
          "--env",
          `TEST_RIDER_DURATION=${settings.durationSeconds + config.drainSeconds}s`,
          "--env",
          `TEST_DRAIN_SECONDS=${config.drainSeconds}`,
          resolve("tests/load/main.js"),
        ],
        {
          ...process.env,
        },
        reportDirectory,
      );
      k6Log += result.output;
      const summaryPath = join(reportDirectory, "k6-summary.json");
      k6Summary = await loadSavedK6Summary(summaryPath);
      checks.push({
        case_id: "LOAD_K6",
        outcome: result.status === 0 ? "PASS" : "FAIL",
        reason:
          result.status === 0
            ? "Bounded k6 role traffic completed"
            : `k6 exited ${String(result.status)}; inspect k6-output.log`,
      });
      if (result.status !== 0) {
        failures.push({ case_id: "LOAD_K6", exit_code: result.status });
      }
      const orderIds = parseIds(k6Log, "TEST_ORDER_ID");
      const riderIds = parseIds(k6Log, "TEST_RIDER_ID");
      orderOutcomes = parseOrderOutcomes(k6Log);
      if (orderIds.length > 0 && riderIds.length > 0) {
        try {
          const pool = new Pool({
            connectionString: config.databaseUrl,
            max: 1,
            connectionTimeoutMillis: config.requestTimeoutMs,
          });
          try {
            checks.push(...(await auditRun(pool, { orderIds, riderIds })));
          } finally {
            await pool.end();
          }
        } catch (error) {
          checks.push({
            case_id: "DB_AUDIT",
            outcome: "BLOCKED",
            reason: safeError(error),
          });
        }
      } else {
        checks.push({
          case_id: "DB_AUDIT",
          outcome: "BLOCKED",
          reason:
            "k6 did not report run-scoped actor/order IDs for reconciliation",
        });
      }
    }
  } catch (error) {
    failures.push({ case_id: "RUNNER", reason: safeError(error) });
    if (!checks.some((check) => check.outcome === "BLOCKED")) {
      checks.push({
        case_id: "RUNNER",
        outcome: "BLOCKED",
        reason: safeError(error),
      });
    }
  }
  const endedAt = new Date().toISOString();
  const input: ReportInput = {
    runId,
    startedAt,
    endedAt,
    profile,
    stage,
    config: redactedConfig(config, profile, stage),
    checks,
    limitations,
    notApplicable,
    failures,
    orderOutcomes,
    ...(k6Summary === undefined ? {} : { k6Summary }),
    k6Log,
    gitCommit: gitCommit(),
  };
  await writeFile(
    join(reportDirectory, "report-input.json"),
    `${JSON.stringify({ ...input, k6Log: "" }, null, 2)}\n`,
    "utf8",
  );
  const status = await generateReport(reportDirectory, input);
  console.log(
    JSON.stringify({
      run_id: runId,
      status,
      report: join(reportDirectory, "report.html"),
    }),
  );
  process.exitCode = status === "PASS" ? 0 : 1;
}

async function preflight(
  config: ReturnType<typeof readTestConfig>,
): Promise<void> {
  const health = await fetch(`${config.apiBaseUrl}/ready`, {
    signal: AbortSignal.timeout(config.requestTimeoutMs),
  });
  if (!health.ok)
    throw new Error(`API readiness returned HTTP ${health.status}`);

  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 1,
    connectionTimeoutMillis: config.requestTimeoutMs,
  });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const identity = await client.query<{
        database_name: string;
        is_read_only: string;
        can_write: boolean;
      }>(
        `SELECT current_database() AS database_name,
              current_setting('transaction_read_only') AS is_read_only,
              EXISTS (
                SELECT 1
                  FROM unnest(ARRAY[
                    'users', 'restaurants', 'riders', 'orders',
                    'order_status_history', 'idempotency_keys', 'payments',
                    'payment_events', 'dispatch_offers', 'outbox_events',
                    'dispatch_attempts'
                  ]) AS tables(table_name)
                 WHERE has_table_privilege(current_user, table_name, 'INSERT')
                    OR has_table_privilege(current_user, table_name, 'UPDATE')
                    OR has_table_privilege(current_user, table_name, 'DELETE')
              ) AS can_write`,
      );
      const row = identity.rows[0];
      if (
        !row?.database_name.startsWith("tomato_test_") ||
        row.is_read_only !== "on" ||
        row.can_write
      ) {
        throw new Error(
          "Database target is not an isolated read-only audit role",
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }

  for (const [name, url] of [
    ["location Redis", config.redisUrl],
    ["queue Redis", config.queueRedisUrl],
  ] as const) {
    const redis = new Redis(url, {
      lazyConnect: true,
      connectTimeout: config.requestTimeoutMs,
      maxRetriesPerRequest: 0,
    });
    try {
      await redis.connect();
      await redis.ping();
    } catch {
      throw new Error(`${name} preflight failed`);
    } finally {
      await redis.quit().catch(() => undefined);
    }
  }
}

function findK6(): string | undefined {
  const candidates = [
    process.env["TEST_K6_PATH"],
    ...(process.platform === "win32" ? ["C:\\Program Files\\k6\\k6.exe"] : []),
    "k6",
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["version"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.status === 0) return candidate;
  }
  return undefined;
}

function loadSettings(profile: TestProfile): {
  rate: number;
  customers: number;
  riders: number;
  duration: string;
  durationSeconds: number;
} {
  const values = {
    smoke: {
      rate: 1,
      customers: 10,
      riders: 10,
      duration: "20s",
      durationSeconds: 20,
    },
    normal: {
      rate: 2,
      customers: 100,
      riders: 100,
      duration: "10m",
      durationSeconds: 600,
    },
    peak: {
      rate: 5,
      customers: 100,
      riders: 100,
      duration: "15m",
      durationSeconds: 900,
    },
    stress: {
      rate: 0,
      customers: 0,
      riders: 0,
      duration: "0s",
      durationSeconds: 0,
    },
    "full-day": {
      rate: 0,
      customers: 0,
      riders: 0,
      duration: "0s",
      durationSeconds: 0,
    },
  } satisfies Record<
    TestProfile,
    {
      rate: number;
      customers: number;
      riders: number;
      duration: string;
      durationSeconds: number;
    }
  >;
  return values[profile];
}

function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): { status: number | null; output: string } {
  const executable =
    process.platform === "win32" && command === "corepack"
      ? "corepack.cmd"
      : command;
  const result = spawnSync(executable, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30 * 60 * 1_000,
    maxBuffer: 20 * 1024 * 1024,
    shell: process.platform === "win32" && command === "corepack",
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function parseArgs(args: string[]): {
  profile?: TestProfile;
  stage?: Stage;
  reportRunId?: string;
  seed?: number;
} {
  const result: {
    profile?: TestProfile;
    stage?: Stage;
    reportRunId?: string;
    seed?: number;
  } = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];
    if (argument === "--profile" && value)
      result.profile = value as TestProfile;
    if (argument === "--stage" && value) result.stage = value as Stage;
    if (argument === "--run" && value) result.reportRunId = value;
    if (argument === "--seed" && value) {
      const seed = Number(value);
      if (!Number.isSafeInteger(seed) || seed < 0) {
        throw new Error("--seed must be a nonnegative safe integer");
      }
      result.seed = seed;
    }
  }
  if (
    result.stage &&
    !new Set<Stage>(["full", "e2e", "concurrency", "load"]).has(result.stage)
  ) {
    throw new Error("Invalid stage; expected e2e, concurrency, load, or full");
  }
  return result;
}

async function rebuildSavedReport(runId: string): Promise<void> {
  if (runId.includes("..") || runId.includes("/") || runId.includes("\\")) {
    throw new Error("Invalid run ID");
  }
  const directory = join(
    safeReportsRoot(process.env["TEST_REPORTS_DIR"]),
    runId,
  );
  const input = JSON.parse(
    await readFile(join(directory, "report-input.json"), "utf8"),
  ) as ReportInput;
  const k6Summary = await loadSavedK6Summary(
    join(directory, "k6-summary.json"),
  );
  const k6Log = await readFile(join(directory, "k6-output.log"), "utf8").catch(
    () => "",
  );
  const status = await generateReport(directory, {
    ...input,
    k6Log,
    ...(k6Summary === undefined ? {} : { k6Summary }),
  });
  console.log(
    JSON.stringify({
      run_id: runId,
      status,
      report: join(directory, "report.html"),
    }),
  );
  process.exitCode = status === "PASS" ? 0 : 1;
}

function redactedConfig(
  config: ReturnType<typeof readTestConfig> | undefined,
  profile: TestProfile,
  stage: Stage,
): Record<string, unknown> {
  if (!config) return { environment: "unavailable" };
  return {
    api_host: new URL(config.apiBaseUrl).host,
    database: new URL(config.databaseUrl).pathname.slice(1),
    profile: config.profile,
    seed: config.seed,
    drain_seconds: config.drainSeconds,
    request_timeout_ms: config.requestTimeoutMs,
    report_directory: config.reportsDir,
    ...(stage === "full" || stage === "load"
      ? { load_settings: loadSettings(profile) }
      : {}),
  };
}

function parseIds(log: string, prefix: string): string[] {
  const marker = `${prefix}:`;
  return [
    ...new Set(
      [...log.matchAll(new RegExp(`${marker}([0-9a-f-]{36})`, "gi"))].map(
        (match) => match[1]!,
      ),
    ),
  ];
}

function parseOrderOutcomes(
  log: string,
): Array<{ order_id: string; last_observed_outcome: string }> {
  const outcomes = new Map<string, string>();
  for (const match of log.matchAll(
    /TEST_ORDER_OUTCOME:([0-9a-f-]{36}):([A-Z_]+)/gi,
  )) {
    outcomes.set(match[1]!, match[2]!);
  }
  return [...outcomes].map(([order_id, last_observed_outcome]) => ({
    order_id,
    last_observed_outcome,
  }));
}

function gitCommit(): string | null {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    timeout: 3_000,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function safeReportsRoot(candidate: string | undefined): string {
  const root = resolve("tests/reports");
  const resolved = resolve(candidate ?? root);
  const difference = relative(root, resolved);
  if (
    isAbsolute(difference) ||
    difference === ".." ||
    difference.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
  ) {
    throw new Error("Report directory must remain inside tests/reports");
  }
  return resolved;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Unknown failure";
  return message
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[REDACTED_DATABASE_URL]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

main().catch((error: unknown) => {
  console.error(safeError(error));
  process.exitCode = 1;
});
