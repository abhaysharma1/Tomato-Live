import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import pino from "pino";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";

function appWith(
  poolQuery = vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }),
  redisPing = vi.fn().mockResolvedValue("PONG"),
): {
  app: ReturnType<typeof createApp>;
  poolQuery: typeof poolQuery;
  redisPing: typeof redisPing;
} {
  const pool = { query: poolQuery } as unknown as Pool;
  const locationRedis = { ping: redisPing } as unknown as Redis;
  const app = createApp({
    env: loadEnvironment({ NODE_ENV: "test" }),
    pool,
    locationRedis,
    logger: pino({ level: "silent" }),
  });
  return { app, poolQuery, redisPing };
}

describe("API foundation", () => {
  it("serves liveness without checking dependencies", async () => {
    const { app, poolQuery, redisPing } = appWith();
    const response = await request(app).get("/health").expect(200);
    expect(response.body).toEqual({ status: "ok" });
    expect(poolQuery).not.toHaveBeenCalled();
    expect(redisPing).not.toHaveBeenCalled();
  });

  it("reports readiness when PostgreSQL and Redis respond", async () => {
    const { app } = appWith();
    await request(app).get("/ready").expect(200, { status: "ready" });
  });

  it("reports dependency failure without exposing internals", async () => {
    const { app } = appWith(
      vi.fn().mockRejectedValue(new Error("private connection details")),
    );
    await request(app).get("/ready").expect(503, { status: "not_ready" });
  });

  it("uses the common not-found error envelope and request id", async () => {
    const { app } = appWith();
    const response = await request(app).get("/absent").expect(404);
    expect(response.body.error).toMatchObject({
      code: "NOT_FOUND",
      request_id: expect.any(String),
    });
    expect(response.headers["x-request-id"]).toBe(
      response.body.error.request_id,
    );
  });

  it("serves OpenAPI JSON", async () => {
    const { app } = appWith();
    const response = await request(app).get("/docs/openapi.json").expect(200);
    expect(response.body.openapi).toBe("3.1.0");
  });

  it("rejects malformed JSON through the common error envelope", async () => {
    const { app } = appWith();
    const response = await request(app)
      .post("/anything")
      .set("Content-Type", "application/json")
      .send("{")
      .expect(400);
    expect(response.body.error.code).toBe("INVALID_JSON");
    expect(response.body.error.request_id).toBeTruthy();
  });
});

describe("environment validation", () => {
  it("rejects invalid ports", () => {
    expect(() => loadEnvironment({ PORT: "70000" })).toThrow(
      /Invalid environment configuration/,
    );
  });

  it("requires webhook secret in production", () => {
    expect(() => loadEnvironment({ NODE_ENV: "production" })).toThrow(
      /PAYMENT_WEBHOOK_SECRET/,
    );
  });
});
