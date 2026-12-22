import { URL } from "node:url";
import { isAbsolute, relative, resolve } from "node:path";

export type TestProfile = "smoke" | "normal" | "peak" | "stress" | "full-day";

export interface TestConfig {
  apiBaseUrl: string;
  databaseUrl: string;
  fixtureDatabaseUrl?: string;
  redisUrl: string;
  queueRedisUrl: string;
  webhookSecret: string;
  profile: TestProfile;
  seed: number;
  drainSeconds: number;
  requestTimeoutMs: number;
  reportsDir: string;
}

const profiles = new Set<TestProfile>([
  "smoke",
  "normal",
  "peak",
  "stress",
  "full-day",
]);

export function readTestConfig(
  env: NodeJS.ProcessEnv = process.env,
): TestConfig {
  if (env["TEST_TARGET_ACK"] !== "disposable-local") {
    throw new Error(
      "Refusing test run: set TEST_TARGET_ACK=disposable-local only for a disposable local environment",
    );
  }
  const apiBaseUrl = required(env, "TEST_API_BASE_URL");
  const databaseUrl = required(env, "TEST_DATABASE_URL");
  const fixtureDatabaseUrl = env["TEST_FIXTURE_DATABASE_URL"]?.trim();
  const redisUrl = required(env, "TEST_REDIS_URL");
  const queueRedisUrl = required(env, "TEST_QUEUE_REDIS_URL");
  const api = parseUrl(apiBaseUrl, "TEST_API_BASE_URL");
  const database = parseUrl(databaseUrl, "TEST_DATABASE_URL");
  const locationRedis = parseUrl(redisUrl, "TEST_REDIS_URL");
  const queueRedis = parseUrl(queueRedisUrl, "TEST_QUEUE_REDIS_URL");
  if (api.protocol !== "http:" || !isLoopback(api.hostname)) {
    throw new Error("Only a loopback HTTP API target is permitted");
  }
  if (!database.pathname.slice(1).startsWith("tomato_test_")) {
    throw new Error(
      "TEST_DATABASE_URL database name must start with tomato_test_",
    );
  }
  if (
    !isLoopback(database.hostname) ||
    !isLoopback(locationRedis.hostname) ||
    !isLoopback(queueRedis.hostname)
  ) {
    throw new Error("Database and Redis targets must be loopback hosts");
  }
  if (fixtureDatabaseUrl) {
    const fixtureDatabase = parseUrl(
      fixtureDatabaseUrl,
      "TEST_FIXTURE_DATABASE_URL",
    );
    if (!fixtureDatabase.pathname.slice(1).startsWith("tomato_test_")) {
      throw new Error(
        "TEST_FIXTURE_DATABASE_URL database name must start with tomato_test_",
      );
    }
    if (!isLoopback(fixtureDatabase.hostname)) {
      throw new Error("Fixture database target must be a loopback host");
    }
  }
  if (env["NODE_ENV"] === "production") {
    throw new Error("Refusing tests when NODE_ENV=production");
  }
  const profile = (env["TEST_PROFILE"] ?? "smoke") as TestProfile;
  if (!profiles.has(profile)) throw new Error("Invalid TEST_PROFILE");
  if (profile === "stress" || profile === "full-day") {
    throw new Error(
      `${profile} is intentionally disabled until a separate load-safety review`,
    );
  }
  const reportsDir = env["TEST_REPORTS_DIR"] ?? "tests/reports";
  const reportsRoot = resolve("tests/reports");
  const resolvedReports = resolve(reportsDir);
  const reportsRelative = relative(reportsRoot, resolvedReports);
  if (
    isAbsolute(reportsRelative) ||
    reportsRelative === ".." ||
    reportsRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
  ) {
    throw new Error("TEST_REPORTS_DIR must remain inside tests/reports");
  }
  return {
    apiBaseUrl: api.toString().replace(/\/$/, ""),
    databaseUrl,
    ...(fixtureDatabaseUrl ? { fixtureDatabaseUrl } : {}),
    redisUrl,
    queueRedisUrl,
    webhookSecret: required(env, "TEST_WEBHOOK_SECRET"),
    profile,
    seed: nonnegativeInteger(env["TEST_SEED"] ?? "42", "TEST_SEED"),
    drainSeconds: positiveInteger(
      env["TEST_DRAIN_SECONDS"] ?? "120",
      "TEST_DRAIN_SECONDS",
    ),
    requestTimeoutMs: positiveInteger(
      env["TEST_REQUEST_TIMEOUT_MS"] ?? "5000",
      "TEST_REQUEST_TIMEOUT_MS",
    ),
    reportsDir: resolvedReports,
  };
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function parseUrl(value: string, name: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return parsed;
}

function nonnegativeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a nonnegative safe integer`);
  }
  return parsed;
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}
