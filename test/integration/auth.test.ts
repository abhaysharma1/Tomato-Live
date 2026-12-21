import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import pino from "pino";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { runMigrations } from "../../src/db/migrate.js";
import { verifyToken } from "../../src/features/auth/tokens.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDatabaseUrl)("authentication and evaluator actors", () => {
  let adminPool: Pool;
  let pool: Pool;
  let schemaName: string;
  const env = loadEnvironment({
    NODE_ENV: "test",
    ENABLE_EVAL_ENDPOINTS: "true",
    JWT_SECRET: "test-secret-that-is-long-enough-for-this-suite",
  });

  beforeAll(async () => {
    if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL is required");
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    schemaName = `tomato_auth_test_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    pool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${schemaName}`,
    });
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool?.end();
    if (schemaName) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await adminPool?.end();
  });

  it("registers a customer and returns a usable signed token", async () => {
    const app = createApp({
      env,
      pool,
      locationRedis: { ping: async () => "PONG" } as never,
      logger: pino({ level: "silent" }),
    });
    const registration = await request(app)
      .post("/api/auth/register")
      .send({
        email: "Customer@Example.com",
        password: "correct-horse-battery",
        display_name: "Customer",
        role: "ADMIN",
      })
      .expect(201);
    expect(registration.body).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
    });
    expect(verifyToken(registration.body.token, env)).toEqual({
      id: registration.body.id,
      role: "CUSTOMER",
    });

    await request(app)
      .post("/api/auth/login")
      .send({
        email: "customer@example.com",
        password: "correct-horse-battery",
      })
      .expect(200);
    await request(app)
      .post("/api/auth/register")
      .send({
        email: "customer@example.com",
        password: "another-password",
        display_name: "Duplicate",
      })
      .expect(409);
  });

  it("returns the exact evaluator response fields and persists each actor", async () => {
    const app = createApp({
      env,
      pool,
      locationRedis: { ping: async () => "PONG" } as never,
      logger: pino({ level: "silent" }),
    });
    const result = await request(app)
      .post("/api/eval/actors")
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 37.7, lng: -122.4 },
        rider_capacity: 2,
      })
      .expect(201);
    expect(Object.keys(result.body).sort()).toEqual([
      "customers",
      "restaurants",
      "riders",
    ]);
    expect(result.body.riders).toHaveLength(2);
    expect(result.body.restaurants).toHaveLength(1);
    expect(result.body.customers).toHaveLength(1);
    expect(result.body.riders[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 2,
    });
    const rider = verifyToken(result.body.riders[0].token, env);
    expect(rider.role).toBe("RIDER");
    expect(rider.rider_id).toBe(result.body.riders[0].id);
    const persisted = await pool.query("SELECT role FROM users WHERE id = $1", [
      rider.id,
    ]);
    expect(persisted.rows[0]?.role).toBe("RIDER");
  });
});
