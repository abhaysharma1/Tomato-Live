import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import pino from "pino";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { runMigrations } from "../../src/db/migrate.js";
import type { PaymentSucceededEvent } from "../../src/features/payments/types.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];
const webhookSecret = "phase-five-integration-secret-not-production";

describe.skipIf(!testDatabaseUrl)("payment webhooks", () => {
  let adminPool: Pool;
  let pool: Pool;
  let schemaName: string;
  const env = loadEnvironment({
    NODE_ENV: "test",
    ENABLE_EVAL_ENDPOINTS: "true",
    JWT_SECRET: "test-secret-that-is-long-enough-for-payments",
    PAYMENT_WEBHOOK_SECRET: webhookSecret,
  });
  let app: ReturnType<typeof createApp>;
  let customer: { id: string; token: string };
  let restaurant: { id: string; token: string };

  beforeAll(async () => {
    if (!testDatabaseUrl) throw new Error("TEST_DATABASE_URL is required");
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    schemaName = `tomato_payment_test_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    pool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${schemaName}`,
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
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 37.7, lng: -122.4 },
        rider_capacity: 2,
      })
      .expect(201);
    customer = actors.body.customers[0] as typeof customer;
    restaurant = actors.body.restaurants[0] as typeof restaurant;
  });

  afterAll(async () => {
    await pool?.end();
    if (schemaName) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await adminPool?.end();
  });

  async function createOrder(total = 1234): Promise<string> {
    const created = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Idempotency-Key", `payment-${randomUUID()}`)
      .send({
        restaurant_id: restaurant.id,
        delivery_location: { lat: 37.71, lng: -122.41 },
        total_minor: total,
      })
      .expect(201);
    return created.body.id as string;
  }

  function signedRequest(
    event: PaymentSucceededEvent,
    options: { timestamp?: number; secret?: string; rawBody?: string } = {},
  ): request.Test {
    const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
    const rawBody = options.rawBody ?? JSON.stringify(event);
    const signature = createHmac("sha256", options.secret ?? webhookSecret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
    return request(app)
      .post("/api/payments/webhook")
      .set("Content-Type", "application/json")
      .set("X-Signature", `t=${timestamp},v1=${signature}`)
      .send(rawBody);
  }

  function event(orderId: string, amount = 1234): PaymentSucceededEvent {
    return {
      id: `evt_${randomUUID()}`,
      type: "payment.succeeded",
      data: { order_id: orderId, amount },
    };
  }

  it("uses the raw body signature and marks payment succeeded atomically", async () => {
    const orderId = await createOrder();
    const rawBody = `{"id":"evt_raw_${randomUUID()}","type":"payment.succeeded","data":{"order_id":"${orderId}","amount":1234}}`;
    const signedEvent = JSON.parse(rawBody) as PaymentSucceededEvent;
    const response = await signedRequest(signedEvent, { rawBody });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ received: true });

    const order = await pool.query(
      "SELECT status, payment_status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0]).toEqual({
      status: "PLACED",
      payment_status: "SUCCEEDED",
    });
    const payment = await pool.query(
      "SELECT amount_minor::text AS amount, status FROM payments WHERE order_id = $1",
      [orderId],
    );
    expect(payment.rows[0]).toEqual({ amount: "1234", status: "SUCCEEDED" });
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${restaurant.token}`)
      .send({ status: "ACCEPTED" })
      .expect(200);
    expect(accepted.body.status).toBe("ACCEPTED");
  });

  it("rejects forged and stale signatures before recording events", async () => {
    const orderId = await createOrder();
    const forged = event(orderId);
    await signedRequest(forged, { secret: "different-webhook-secret" }).expect(
      401,
    );
    const stale = event(orderId);
    await signedRequest(stale, {
      timestamp: Math.floor(Date.now() / 1000) - 301,
    }).expect(401);
    const future = event(orderId);
    await signedRequest(future, {
      timestamp: Math.floor(Date.now() / 1000) + 301,
    }).expect(401);
    const count = await pool.query(
      "SELECT count(*)::int AS count FROM payment_events WHERE order_id = $1",
      [orderId],
    );
    expect(count.rows[0]?.count).toBe(0);
  });

  it("rejects an amount mismatch and consumes the event ID", async () => {
    const orderId = await createOrder();
    const wrongAmount = event(orderId, 1235);
    const first = await signedRequest(wrongAmount).expect(409);
    expect(first.body.error.code).toBe("PAYMENT_AMOUNT_MISMATCH");
    const corrected = {
      ...wrongAmount,
      data: { ...wrongAmount.data, amount: 1234 },
    };
    const replay = await signedRequest(corrected).expect(409);
    expect(replay.body.error.code).toBe("WEBHOOK_REPLAY");
    const order = await pool.query(
      "SELECT payment_status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0]?.payment_status).toBe("PENDING");
  });

  it("applies at most once and rejects a concurrent replay", async () => {
    const orderId = await createOrder();
    const paymentEvent = event(orderId);
    const results = await Promise.all([
      signedRequest(paymentEvent),
      signedRequest(paymentEvent),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const eventRows = await pool.query(
      "SELECT count(*)::int AS count FROM payment_events WHERE provider_event_id = $1",
      [paymentEvent.id],
    );
    const paymentRows = await pool.query(
      "SELECT count(*)::int AS count FROM payments WHERE order_id = $1",
      [orderId],
    );
    expect(eventRows.rows[0]?.count).toBe(1);
    expect(paymentRows.rows[0]?.count).toBe(1);
  });

  it("records late payment for a cancelled order without reviving it", async () => {
    const orderId = await createOrder();
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ status: "CANCELLED" })
      .expect(200);
    await signedRequest(event(orderId)).expect(200);
    const result = await pool.query(
      `SELECT o.status, o.payment_status, p.status AS recorded_payment_status
         FROM orders o JOIN payments p ON p.order_id = o.id
        WHERE o.id = $1`,
      [orderId],
    );
    expect(result.rows[0]).toEqual({
      status: "CANCELLED",
      payment_status: "REFUND_PENDING",
      recorded_payment_status: "REFUND_PENDING",
    });
  });

  it("marks a paid order refund-pending when it is cancelled", async () => {
    const orderId = await createOrder();
    await signedRequest(event(orderId)).expect(200);
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ status: "CANCELLED" })
      .expect(200);
    const result = await pool.query(
      `SELECT o.status, o.payment_status, p.status AS recorded_payment_status
         FROM orders o JOIN payments p ON p.order_id = o.id
        WHERE o.id = $1`,
      [orderId],
    );
    expect(result.rows[0]).toEqual({
      status: "CANCELLED",
      payment_status: "REFUND_PENDING",
      recorded_payment_status: "REFUND_PENDING",
    });
  });
});
