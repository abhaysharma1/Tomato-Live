import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import pino from "pino";
import jwt from "jsonwebtoken";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { issueToken } from "../../src/features/auth/tokens.js";

function appWith(
  poolQuery = vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }),
  redisPing = vi.fn().mockResolvedValue("PONG"),
): {
  app: ReturnType<typeof createApp>;
  poolQuery: typeof poolQuery;
  redisPing: typeof redisPing;
} {
  const pool = { query: poolQuery } as unknown as Pool;
  const subscriber = {
    on: vi.fn(),
    subscribe: vi.fn().mockResolvedValue(1),
    unsubscribe: vi.fn().mockResolvedValue(1),
    quit: vi.fn().mockResolvedValue("OK"),
  };
  const locationRedis = {
    ping: redisPing,
    duplicate: vi.fn(() => subscriber),
  } as unknown as Redis;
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

  it("rejects the evaluator hook when disabled", async () => {
    const { app } = appWith();
    await request(app)
      .post("/api/eval/actors")
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 0, lng: 0 },
        rider_capacity: 2,
      })
      .expect(404);
  });

  it("verifies bearer tokens and rejects invalid tokens", async () => {
    const { app } = appWith();
    const env = loadEnvironment({ NODE_ENV: "test" });
    const token = issueToken(
      { id: "fc07eaeb-4da0-49db-8e0f-6a5def5236bb", role: "CUSTOMER" },
      env,
    );
    await request(app)
      .get("/api/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(200, {
        id: "fc07eaeb-4da0-49db-8e0f-6a5def5236bb",
        role: "CUSTOMER",
      });
    await request(app)
      .get("/api/auth/me")
      .set("Authorization", "Bearer invalid")
      .expect(401);
    await request(app)
      .get("/api/auth/me")
      .set(
        "Authorization",
        `Bearer ${jwt.sign(
          {
            role: "CUSTOMER",
            sub: "fc07eaeb-4da0-49db-8e0f-6a5def5236bb",
            iss: env.JWT_ISSUER,
            aud: env.JWT_AUDIENCE,
            exp: Math.floor(Date.now() / 1000) - 1,
          },
          env.JWT_SECRET,
          { algorithm: "HS256" },
        )}`,
      )
      .expect(401);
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

  it("requires authentication and validates support questions", async () => {
    const { app } = appWith();
    await request(app)
      .post("/api/support/ask")
      .send({
        order_id: "f6034c13-52d6-492b-a4aa-18a1c841164a",
        question: "Where is my order?",
      })
      .expect(401);
    const env = loadEnvironment({ NODE_ENV: "test" });
    const token = issueToken(
      { id: "fc07eaeb-4da0-49db-8e0f-6a5def5236bb", role: "CUSTOMER" },
      env,
    );
    await request(app)
      .post("/api/support/ask")
      .set("Authorization", `Bearer ${token}`)
      .send({ order_id: "f6034c13-4da0-49db-8e0f-6a5def5236bb", question: "" })
      .expect(400);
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

  it("rejects evaluator hooks in production", () => {
    expect(() =>
      loadEnvironment({
        NODE_ENV: "production",
        PAYMENT_WEBHOOK_SECRET: "configured",
        ENABLE_EVAL_ENDPOINTS: "true",
        JWT_SECRET: "production-secret-that-is-long-enough",
      }),
    ).toThrow(/ENABLE_EVAL_ENDPOINTS/);
  });
});
