import { describe, expect, it } from "vitest";
import { readTestConfig } from "./config.js";

const safeEnvironment: NodeJS.ProcessEnv = {
  TEST_TARGET_ACK: "disposable-local",
  TEST_API_BASE_URL: "http://127.0.0.1:3100",
  TEST_DATABASE_URL:
    "postgres://tester:secret@127.0.0.1:5432/tomato_test_config",
  TEST_REDIS_URL: "redis://127.0.0.1:6379/14",
  TEST_QUEUE_REDIS_URL: "redis://127.0.0.1:6380/14",
  TEST_WEBHOOK_SECRET: "test-only-not-production",
};

describe("test target safety configuration", () => {
  it("accepts an explicitly acknowledged loopback disposable target", () => {
    expect(readTestConfig(safeEnvironment)).toMatchObject({
      profile: "smoke",
      seed: 42,
      drainSeconds: 120,
    });
  });

  it.each([
    ["missing acknowledgement", { TEST_TARGET_ACK: undefined }],
    ["remote API", { TEST_API_BASE_URL: "https://staging.example.invalid" }],
    [
      "non-test database",
      {
        TEST_DATABASE_URL:
          "postgres://tester:secret@127.0.0.1:5432/tomato_live",
      },
    ],
    ["production environment", { NODE_ENV: "production" }],
    ["full-day profile", { TEST_PROFILE: "full-day" }],
    [
      "remote database",
      {
        TEST_DATABASE_URL:
          "postgres://tester:secret@db.example.invalid:5432/tomato_test_remote",
      },
    ],
    ["reports outside tests", { TEST_REPORTS_DIR: "../reports" }],
  ])("fails closed for %s", (_name, override) => {
    const env = { ...safeEnvironment, ...override };
    expect(() => readTestConfig(env)).toThrow();
  });
});
