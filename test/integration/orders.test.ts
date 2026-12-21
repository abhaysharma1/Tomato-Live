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

describe.skipIf(!testDatabaseUrl)("orders and idempotency", () => {
  let adminPool: Pool;
  let pool: Pool;
  let schemaName: string;
  const env = loadEnvironment({
    NODE_ENV: "test",
    ENABLE_EVAL_ENDPOINTS: "true",
    JWT_SECRET: "test-secret-that-is-long-enough-for-orders",
  });
  let app: ReturnType<typeof createApp>;
  let customer: { id: string; token: string };
  let otherCustomer: { id: string; token: string };
  let restaurant: { id: string; token: string };

  beforeAll(async () => {
    if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL is required");
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    schemaName = `tomato_orders_test_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    pool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${schemaName}`,
      max: 20,
    });
    await runMigrations(pool);
    app = createApp({
      env,
      pool,
      locationRedis: { ping: async () => "PONG" } as never,
      logger: pino({ level: "silent" }),
    });
    const actors = await request(app)
      .post("/api/eval/actors")
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 37.7, lng: -122.4 },
        rider_capacity: 2,
      })
      .expect(201);
    customer = actors.body.customers[0] as typeof customer;
    otherCustomer = actors.body.customers[1] as typeof otherCustomer;
    restaurant = actors.body.restaurants[0] as typeof restaurant;
  });

  afterAll(async () => {
    await pool?.end();
    if (schemaName) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await adminPool?.end();
  });

  const orderBody = (
    totalMinor = 1234,
  ): {
    restaurant_id: string;
    delivery_location: { lat: number; lng: number };
    total_minor: number;
  } => ({
    restaurant_id: restaurant.id,
    delivery_location: { lat: 37.71, lng: -122.41 },
    total_minor: totalMinor,
  });

  it("creates one order for 100 concurrent identical requests", async () => {
    const key = `concurrent-${randomUUID()}`;
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        request(app)
          .post("/api/orders")
          .set("Authorization", `Bearer ${customer.token}`)
          .set("Idempotency-Key", key)
          .send(orderBody()),
      ),
    );
    expect(responses.every((response) => response.status === 201)).toBe(true);
    expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
    const customerId = verifyToken(customer.token, env).id;
    const count = await pool.query(
      `SELECT count(*)::int AS count
         FROM orders o
         JOIN idempotency_keys k ON k.order_id = o.id
        WHERE k.customer_id = $1 AND k.idempotency_key = $2`,
      [customerId, key],
    );
    expect(count.rows[0]?.count).toBe(1);
  }, 60_000);

  it("returns the stored response on replay and conflicts on changed input", async () => {
    const key = `replay-${randomUUID()}`;
    const first = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", key)
      .send(orderBody())
      .expect(201);
    const replay = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", key)
      .send(orderBody())
      .expect(201);
    expect(replay.body).toEqual(first.body);
    const conflict = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", key)
      .send(orderBody(1235))
      .expect(409);
    expect(conflict.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("enforces ownership, payment gating, and records READY once", async () => {
    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", `status-${randomUUID()}`)
      .send(orderBody())
      .expect(201);
    const orderId = created.body.id as string;
    await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .expect(200);
    await request(app)
      .get(`/api/orders/${orderId}`)
      .set("Authorization", `Bearer ${otherCustomer.token}`)
      .expect(403);
    await request(app)
      .get(`/api/orders/${orderId}`)
      .set(
        "Authorization",
        `Bearer ${customer.token.replace(/\.[^.]+$/, ".invalid")}`,
      )
      .expect(401);
    const unpaidAcceptance = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: "ACCEPTED" })
      .expect(409);
    expect(unpaidAcceptance.body.error.code).toBe("PAYMENT_REQUIRED");

    await pool.query(
      "UPDATE orders SET payment_status = 'SUCCEEDED' WHERE id = $1",
      [orderId],
    );
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: "ACCEPTED" })
      .expect(200);
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: "READY" })
      .expect(200);
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: "READY" })
      .expect(200);
    const result = await pool.query(
      `SELECT o.dispatch_status,
              (SELECT count(*)::int FROM outbox_events
                WHERE aggregate_id = o.id AND event_type = 'ORDER_READY') AS ready_events
         FROM orders o WHERE o.id = $1`,
      [orderId],
    );
    expect(result.rows[0]).toEqual({
      dispatch_status: "WAITING",
      ready_events: 1,
    });
  });

  it("requires a customer token and idempotency key", async () => {
    await request(app).post("/api/orders").send(orderBody()).expect(401);
    await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send(orderBody())
      .expect(400);
  });

  it("allows customer cancellation before restaurant acceptance", async () => {
    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", `cancel-${randomUUID()}`)
      .send(orderBody())
      .expect(201);
    const cancelled = await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ status: "CANCELLED" })
      .expect(200);
    expect(cancelled.body.status).toBe("CANCELLED");
    await request(app)
      .post(`/api/orders/${created.body.id}/status`)
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ status: "ACCEPTED" })
      .expect(409);
  });
});
