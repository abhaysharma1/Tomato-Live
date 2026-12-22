import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import pino from "pino";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { runMigrations } from "../../src/db/migrate.js";
import { DispatchService } from "../../src/features/dispatch/service.js";
import { OfferService } from "../../src/features/dispatch/offer-service.js";
import { OfferExpiryService } from "../../src/features/dispatch/expiry-service.js";
import { OrdersService } from "../../src/features/orders/service.js";
import { issueToken } from "../../src/features/auth/tokens.js";
import { createQueues, type QueueSet } from "../../src/infra/queues.js";
import {
  riderGeoKey,
  riderLastSeenKey,
  latestLocationKey,
  updateRiderLocation,
} from "../../src/features/locations/service.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];
const testRedisUrl = process.env["TEST_REDIS_URL"];
const dispatchTestRedisUrl = testRedisUrl
  ? getRedisDatabaseUrl(testRedisUrl, 1)
  : undefined;

describe.skipIf(!testDatabaseUrl || !testRedisUrl)("dispatch engine", () => {
  let adminPool: Pool;
  let pool: Pool;
  let locationRedis: Redis;
  let queueRedis: Redis;
  let queues: QueueSet;
  let schemaName: string;
  const trackedRiderIds: string[] = [];
  const trackedJobIds: string[] = [];
  const trackedExpiryJobIds: string[] = [];
  const logger = pino({ level: "silent" });
  const env = loadEnvironment({
    NODE_ENV: "test",
    ENABLE_EVAL_ENDPOINTS: "true",
    JWT_SECRET: "test-secret-that-is-long-enough-for-dispatch",
  });
  let customerId: string;
  let restaurantUserId: string;
  let restaurantId: string;

  beforeAll(async () => {
    if (!testDatabaseUrl || !dispatchTestRedisUrl) {
      throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required");
    }
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    schemaName = `tomato_dispatch_test_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    pool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${schemaName}`,
      max: 24,
    });
    await runMigrations(pool);
    locationRedis = new Redis(dispatchTestRedisUrl);
    queueRedis = new Redis(dispatchTestRedisUrl, {
      maxRetriesPerRequest: null,
    });
    await Promise.all([locationRedis.ping(), queueRedis.ping()]);
    queues = createQueues(queueRedis, logger);
    customerId = randomUUID();
    restaurantUserId = randomUUID();
    restaurantId = randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, display_name)
       VALUES ($1, 'CUSTOMER', 'dispatch customer'),
              ($2, 'RESTAURANT', 'dispatch restaurant')`,
      [customerId, restaurantUserId],
    );
    await pool.query(
      `INSERT INTO restaurants (id, user_id, name, latitude, longitude)
       VALUES ($1, $2, 'dispatch restaurant', 37.7, -122.4)`,
      [restaurantId, restaurantUserId],
    );
  });

  afterEach(async () => {
    if (trackedRiderIds.length > 0) {
      await locationRedis.zrem(riderGeoKey, ...trackedRiderIds);
      await locationRedis.zrem(riderLastSeenKey, ...trackedRiderIds);
      await locationRedis.del(...trackedRiderIds.map(latestLocationKey));
      trackedRiderIds.length = 0;
    }
    if (trackedJobIds.length > 0) {
      for (const jobId of trackedJobIds) {
        const job = await queues.dispatch.getJob(jobId);
        await job?.remove();
      }
      trackedJobIds.length = 0;
    }
    if (trackedExpiryJobIds.length > 0) {
      for (const jobId of trackedExpiryJobIds) {
        const job = await queues.offerExpiry.getJob(jobId);
        await job?.remove();
      }
      trackedExpiryJobIds.length = 0;
    }
  });

  afterAll(async () => {
    await queues?.close();
    await locationRedis?.quit();
    await queueRedis?.quit();
    await pool?.end();
    if (schemaName) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await adminPool?.end();
  });

  function service(cooldownSeconds = 60): DispatchService {
    return new DispatchService(
      pool,
      locationRedis,
      queues.dispatch,
      logger,
      cooldownSeconds,
    );
  }

  async function createOrder(): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO orders
        (id, customer_id, restaurant_id, status, dispatch_status,
         delivery_latitude, delivery_longitude, total_minor)
       VALUES ($1, $2, $3, 'READY', 'WAITING', 37.71, -122.41, 1234)`,
      [id, customerId, restaurantId],
    );
    return id;
  }

  async function createRider(capacity = 1): Promise<{
    riderId: string;
    userId: string;
  }> {
    const riderId = randomUUID();
    const userId = randomUUID();
    trackedRiderIds.push(riderId);
    await pool.query(
      "INSERT INTO users (id, role, display_name) VALUES ($1, 'RIDER', 'dispatch rider')",
      [userId],
    );
    await pool.query(
      "INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, $3)",
      [riderId, userId, capacity],
    );
    return { riderId, userId };
  }

  async function locate(riderId: string, lng: number): Promise<void> {
    await updateRiderLocation(locationRedis, riderId, { lat: 37.7, lng });
  }

  async function createOffer(riderCapacity = 1): Promise<{
    orderId: string;
    riderId: string;
    riderUserId: string;
    offerId: string;
  }> {
    const orderId = await createOrder();
    const rider = await createRider(riderCapacity);
    await locate(rider.riderId, -122.4);
    const result = await service().dispatch({
      order_id: orderId,
      event_id: randomUUID(),
      reason: "ORDER_READY",
      attempt: 0,
    });
    if (result.outcome !== "offer_created" || !result.offer_id) {
      throw new Error("Dispatch did not create the test offer");
    }
    const selectedRiderId = result.rider_id;
    if (!selectedRiderId) throw new Error("Dispatch returned no rider ID");
    const selectedRider = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM riders WHERE id = $1",
      [selectedRiderId],
    );
    const riderUserId = selectedRider.rows[0]?.user_id;
    if (!riderUserId) throw new Error("Selected rider was not found");
    return {
      orderId,
      riderId: selectedRiderId,
      riderUserId,
      offerId: result.offer_id,
    };
  }

  it("creates one offer for 20 concurrent jobs on the same order", async () => {
    const orderId = await createOrder();
    const rider = await createRider(2);
    await locate(rider.riderId, -122.4);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        service().dispatch({
          order_id: orderId,
          event_id: randomUUID(),
          reason: index === 0 ? "ORDER_READY" : "RECONCILIATION",
          attempt: 0,
        }),
      ),
    );
    expect(
      results.filter((result) => result.outcome === "offer_created"),
    ).toHaveLength(1);
    const state = await pool.query(
      `SELECT o.dispatch_status, r.reserved_slots,
              (SELECT count(*)::int FROM dispatch_offers
                WHERE order_id = o.id AND status = 'PENDING') AS pending
         FROM orders o CROSS JOIN riders r
        WHERE o.id = $1 AND r.id = $2`,
      [orderId, rider.riderId],
    );
    expect(state.rows[0]).toEqual({
      dispatch_status: "OFFERED",
      reserved_slots: 1,
      pending: 1,
    });
    const events = await pool.query(
      `SELECT payload
         FROM outbox_events
        WHERE aggregate_id = $1 AND event_type = 'OFFER_CREATED'`,
      [orderId],
    );
    expect(events.rows).toHaveLength(1);
  }, 30_000);

  it("skips a full nearest rider and offers to the next eligible rider", async () => {
    const orderId = await createOrder();
    const fullRider = await createRider(1);
    const availableRider = await createRider(1);
    await pool.query("UPDATE riders SET reserved_slots = 1 WHERE id = $1", [
      fullRider.riderId,
    ]);
    await locate(fullRider.riderId, -122.4);
    await locate(availableRider.riderId, -122.405);

    const result = await service().dispatch({
      order_id: orderId,
      event_id: randomUUID(),
      reason: "ORDER_READY",
      attempt: 0,
    });
    expect(result.outcome).toBe("offer_created");
    expect(result.rider_id).toBe(availableRider.riderId);
    const attempts = await pool.query(
      `SELECT candidate_rider_id, reason_code
         FROM dispatch_attempts
        WHERE order_id = $1
        ORDER BY attempt_number`,
      [orderId],
    );
    expect(attempts.rows).toEqual([
      {
        candidate_rider_id: fullRider.riderId,
        reason_code: "RIDER_AT_CAPACITY",
      },
      {
        candidate_rider_id: availableRider.riderId,
        reason_code: "OFFER_CREATED",
      },
    ]);
  });

  it("does not exceed rider capacity across concurrent different orders", async () => {
    const rider = await createRider(2);
    await locate(rider.riderId, -122.4);
    const orderIds = await Promise.all([
      createOrder(),
      createOrder(),
      createOrder(),
    ]);
    const results = await Promise.all(
      orderIds.map((orderId) =>
        service().dispatch({
          order_id: orderId,
          event_id: randomUUID(),
          reason: "ORDER_READY",
          attempt: 0,
        }),
      ),
    );
    expect(
      results.filter((result) => result.outcome === "offer_created"),
    ).toHaveLength(2);
    const state = await pool.query(
      `SELECT reserved_slots, active_orders, capacity
         FROM riders WHERE id = $1`,
      [rider.riderId],
    );
    expect(state.rows[0]).toEqual({
      reserved_slots: 2,
      active_orders: 0,
      capacity: 2,
    });
    const pending = await pool.query(
      `SELECT count(*)::int AS count
         FROM dispatch_offers
        WHERE rider_id = $1 AND status = 'PENDING'`,
      [rider.riderId],
    );
    expect(pending.rows[0]?.count).toBe(2);
  }, 30_000);

  it("keeps capacity at two when 100 orders compete concurrently", async () => {
    const rider = await createRider(2);
    await locate(rider.riderId, -122.4);
    const orderIds = await Promise.all(
      Array.from({ length: 100 }, () => createOrder()),
    );

    const results = await Promise.all(
      orderIds.map((orderId) =>
        service().dispatch({
          order_id: orderId,
          event_id: randomUUID(),
          reason: "ORDER_READY",
          attempt: 0,
        }),
      ),
    );
    trackedJobIds.push(...orderIds.map((id) => `dispatch-retry-${id}-1`));

    expect(
      results.filter((result) => result.outcome === "offer_created"),
    ).toHaveLength(2);

    const state = await pool.query(
      `SELECT r.capacity, r.reserved_slots, r.active_orders,
              (SELECT count(*)::int FROM dispatch_offers d
                WHERE d.rider_id = r.id AND d.status = 'PENDING') AS pending
         FROM riders r
        WHERE r.id = $1`,
      [rider.riderId],
    );
    expect(state.rows[0]).toEqual({
      capacity: 2,
      reserved_slots: 2,
      active_orders: 0,
      pending: 2,
    });

    const orderState = await pool.query(
      `SELECT count(*) FILTER (WHERE dispatch_status = 'OFFERED')::int AS offered,
              count(*) FILTER (WHERE dispatch_status = 'WAITING')::int AS waiting
         FROM orders
        WHERE id = ANY($1::uuid[])`,
      [orderIds],
    );
    expect(orderState.rows[0]).toEqual({ offered: 2, waiting: 98 });
  }, 60_000);

  it("leaves orders retryable and schedules a delayed job when no rider is fresh", async () => {
    const orderId = await createOrder();
    const result = await service().dispatch({
      order_id: orderId,
      event_id: randomUUID(),
      reason: "ORDER_READY",
      attempt: 0,
    });
    expect(result.outcome).toBe("retry_scheduled");
    const retryJobId = `dispatch-retry-${orderId}-1`;
    trackedJobIds.push(retryJobId);
    const retryJob = await queues.dispatch.getJob(retryJobId);
    expect(retryJob?.opts.delay).toBe(5_000);
    const state = await pool.query(
      `SELECT status, dispatch_status
         FROM orders WHERE id = $1`,
      [orderId],
    );
    expect(state.rows[0]).toEqual({
      status: "READY",
      dispatch_status: "WAITING",
    });
    const attempts = await pool.query(
      `SELECT reason_code, radius_km
         FROM dispatch_attempts WHERE order_id = $1`,
      [orderId],
    );
    expect(attempts.rows).toEqual([
      { reason_code: "NO_FRESH_CANDIDATE", radius_km: 10 },
    ]);
  });

  it("excludes recently expired riders during the configured cooldown", async () => {
    const orderId = await createOrder();
    const rider = await createRider(1);
    await locate(rider.riderId, -122.4);
    await pool.query(
      `INSERT INTO dispatch_offers
        (id, order_id, rider_id, status, attempt_number, expires_at, resolved_at)
       VALUES ($1, $2, $3, 'EXPIRED', 1,
               clock_timestamp() - interval '1 second',
               clock_timestamp())`,
      [randomUUID(), orderId, rider.riderId],
    );
    const result = await service(300).dispatch({
      order_id: orderId,
      event_id: randomUUID(),
      reason: "ORDER_READY",
      attempt: 0,
    });
    expect(result.outcome).toBe("retry_scheduled");
    const attempt = await pool.query(
      `SELECT reason_code
         FROM dispatch_attempts
        WHERE order_id = $1`,
      [orderId],
    );
    expect(attempt.rows).toEqual([{ reason_code: "RIDER_IN_COOLDOWN" }]);
  });

  it("returns exactly the evaluator offers shape for the owning rider", async () => {
    const orderId = await createOrder();
    const rider = await createRider(1);
    await locate(rider.riderId, -122.4);
    const result = await service().dispatch({
      order_id: orderId,
      event_id: randomUUID(),
      reason: "ORDER_READY",
      attempt: 0,
    });
    expect(result.outcome).toBe("offer_created");
    const token = issueToken(
      { id: rider.userId, role: "RIDER", rider_id: rider.riderId },
      env,
    );
    const app = createApp({
      env,
      pool,
      locationRedis,
      logger,
    });
    const response = await request(app)
      .get(`/api/riders/${rider.riderId}/offers`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(response.body).toEqual({
      offers: [{ offer_id: result.offer_id, order_id: orderId }],
    });
    expect(Object.keys(response.body.offers[0] as object).sort()).toEqual([
      "offer_id",
      "order_id",
    ]);
    const accepted = await request(app)
      .post(
        `/api/riders/${rider.riderId}/offers/${result.offer_id as string}/accept`,
      )
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(accepted.body).toEqual({
      offer_id: result.offer_id,
      order_id: orderId,
      rider_id: rider.riderId,
      dispatch_status: "ASSIGNED",
    });
  });

  it("accepts an offer once and returns the same assignment on duplicates", async () => {
    const offer = await createOffer(2);
    const offerService = new OfferService(pool, logger);
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        offerService.acceptOffer(offer.riderId, offer.offerId),
      ),
    );
    expect(
      results.every((result) => result.dispatch_status === "ASSIGNED"),
    ).toBe(true);
    const state = await pool.query(
      `SELECT o.rider_id, o.dispatch_status, r.reserved_slots, r.active_orders,
              d.status AS offer_status,
              (SELECT count(*)::int FROM outbox_events
                WHERE aggregate_id = o.id AND event_type = 'ORDER_ASSIGNED') AS assignment_events
         FROM orders o
         JOIN riders r ON r.id = o.rider_id
         JOIN dispatch_offers d ON d.order_id = o.id
        WHERE o.id = $1`,
      [offer.orderId],
    );
    expect(state.rows[0]).toEqual({
      rider_id: offer.riderId,
      dispatch_status: "ASSIGNED",
      reserved_slots: 0,
      active_orders: 1,
      offer_status: "ACCEPTED",
      assignment_events: 1,
    });
  }, 30_000);

  it("expires once, releases the reservation, and dispatches the next candidate", async () => {
    const offer = await createOffer();
    await pool.query(
      "UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [offer.offerId],
    );
    const expiryService = new OfferExpiryService(
      pool,
      queues.offerExpiry,
      logger,
    );
    const job = {
      offer_id: offer.offerId,
      order_id: offer.orderId,
      event_id: randomUUID(),
      expires_at: new Date(0).toISOString(),
    };
    expect((await expiryService.expire(job)).outcome).toBe("expired");
    expect((await expiryService.expire(job)).outcome).toBe("already_resolved");
    const state = await pool.query(
      `SELECT o.dispatch_status, r.reserved_slots, d.status AS offer_status,
              (SELECT count(*)::int FROM outbox_events
                WHERE aggregate_id = o.id AND event_type = 'OFFER_EXPIRED') AS expiry_events
         FROM orders o
         JOIN riders r ON r.id = $2
         JOIN dispatch_offers d ON d.id = $3
        WHERE o.id = $1`,
      [offer.orderId, offer.riderId, offer.offerId],
    );
    expect(state.rows[0]).toEqual({
      dispatch_status: "WAITING",
      reserved_slots: 0,
      offer_status: "EXPIRED",
      expiry_events: 1,
    });
    const events = await pool.query(
      `SELECT count(*)::int AS count
         FROM outbox_events
        WHERE aggregate_id = $1 AND event_type = 'OFFER_EXPIRED'`,
      [offer.orderId],
    );
    expect(events.rows[0]?.count).toBe(1);
  });

  it("reschedules an expiry job that arrives before its database deadline", async () => {
    const offer = await createOffer();
    const retryJobId = `offer-expiry-retry-${offer.offerId}-1`;
    trackedExpiryJobIds.push(retryJobId);
    const result = await new OfferExpiryService(
      pool,
      queues.offerExpiry,
      logger,
    ).expire({
      offer_id: offer.offerId,
      order_id: offer.orderId,
      event_id: randomUUID(),
      expires_at: new Date(0).toISOString(),
    });
    expect(result.outcome).toBe("rescheduled");
    expect(
      (await queues.offerExpiry.getJob(retryJobId))?.opts.delay,
    ).toBeGreaterThan(0);
    const state = await pool.query(
      "SELECT status FROM dispatch_offers WHERE id = $1",
      [offer.offerId],
    );
    expect(state.rows[0]?.status).toBe("PENDING");
  });

  it("cancellation releases pending and accepted capacity exactly once", async () => {
    const pending = await createOffer();
    const ordersService = new OrdersService(pool);
    await ordersService.updateStatus(
      pending.orderId,
      { id: restaurantUserId, role: "RESTAURANT" },
      "CANCELLED",
    );
    await ordersService.updateStatus(
      pending.orderId,
      { id: restaurantUserId, role: "RESTAURANT" },
      "CANCELLED",
    );
    const pendingState = await pool.query(
      `SELECT o.rider_id, r.reserved_slots, r.active_orders, d.status AS offer_status
         FROM orders o
         JOIN riders r ON r.id = $2
         JOIN dispatch_offers d ON d.id = $3
        WHERE o.id = $1`,
      [pending.orderId, pending.riderId, pending.offerId],
    );
    expect(pendingState.rows[0]).toEqual({
      rider_id: null,
      reserved_slots: 0,
      active_orders: 0,
      offer_status: "CANCELLED",
    });

    const accepted = await createOffer();
    await new OfferService(pool, logger).acceptOffer(
      accepted.riderId,
      accepted.offerId,
    );
    await ordersService.updateStatus(
      accepted.orderId,
      { id: restaurantUserId, role: "RESTAURANT" },
      "CANCELLED",
    );
    const acceptedState = await pool.query(
      `SELECT o.rider_id, r.reserved_slots, r.active_orders, d.status AS offer_status
         FROM orders o
         JOIN riders r ON r.id = $2
         JOIN dispatch_offers d ON d.id = $3
        WHERE o.id = $1`,
      [accepted.orderId, accepted.riderId, accepted.offerId],
    );
    expect(acceptedState.rows[0]).toEqual({
      rider_id: null,
      reserved_slots: 0,
      active_orders: 0,
      offer_status: "CANCELLED",
    });
  });

  it("serializes acceptance against cancellation without leaking capacity", async () => {
    const offer = await createOffer();
    const [accepted, cancelled] = await Promise.allSettled([
      new OfferService(pool, logger).acceptOffer(offer.riderId, offer.offerId),
      new OrdersService(pool).updateStatus(
        offer.orderId,
        { id: restaurantUserId, role: "RESTAURANT" },
        "CANCELLED",
      ),
    ]);
    expect(cancelled.status).toBe("fulfilled");
    if (accepted.status === "rejected") {
      expect(accepted.reason).toMatchObject({ code: "OFFER_NOT_PENDING" });
    }
    const state = await pool.query(
      `SELECT o.status, o.rider_id, r.reserved_slots, r.active_orders,
              d.status AS offer_status
         FROM orders o
         JOIN riders r ON r.id = $2
         JOIN dispatch_offers d ON d.id = $3
        WHERE o.id = $1`,
      [offer.orderId, offer.riderId, offer.offerId],
    );
    expect(state.rows[0]).toEqual({
      status: "CANCELLED",
      rider_id: null,
      reserved_slots: 0,
      active_orders: 0,
      offer_status: "CANCELLED",
    });
  });

  it("releases active capacity once on duplicate delivery", async () => {
    const offer = await createOffer();
    await new OfferService(pool, logger).acceptOffer(
      offer.riderId,
      offer.offerId,
    );
    const ordersService = new OrdersService(pool);
    const riderActor = { id: offer.riderUserId, role: "RIDER" as const };
    await ordersService.updateStatus(offer.orderId, riderActor, "PICKED_UP");
    await ordersService.updateStatus(offer.orderId, riderActor, "DELIVERED");
    await ordersService.updateStatus(offer.orderId, riderActor, "DELIVERED");
    const rider = await pool.query(
      `SELECT reserved_slots, active_orders
         FROM riders WHERE id = $1`,
      [offer.riderId],
    );
    expect(rider.rows[0]).toEqual({ reserved_slots: 0, active_orders: 0 });
  });

  it("serializes accept-versus-expiry without leaking reserved capacity", async () => {
    const offer = await createOffer();
    await pool.query(
      "UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [offer.offerId],
    );
    const result = await Promise.allSettled([
      new OfferService(pool, logger).acceptOffer(offer.riderId, offer.offerId),
      new OfferExpiryService(pool, queues.offerExpiry, logger).expire({
        offer_id: offer.offerId,
        order_id: offer.orderId,
        event_id: randomUUID(),
        expires_at: new Date(0).toISOString(),
      }),
    ]);
    expect(result[0]?.status).toBe("rejected");
    if (result[0]?.status === "rejected") {
      expect(result[0].reason).toMatchObject({
        code: expect.stringMatching(/^OFFER_(EXPIRED|NOT_PENDING)$/),
      });
    }
    expect(
      result.some(
        (entry) =>
          entry.status === "fulfilled" &&
          "outcome" in entry.value &&
          entry.value.outcome === "expired",
      ),
    ).toBe(true);
    const state = await pool.query(
      `SELECT d.status, o.rider_id, r.reserved_slots, r.active_orders
         FROM dispatch_offers d
         JOIN orders o ON o.id = d.order_id
         JOIN riders r ON r.id = d.rider_id
        WHERE d.id = $1`,
      [offer.offerId],
    );
    expect(state.rows[0]).toEqual({
      status: "EXPIRED",
      rider_id: null,
      reserved_slots: 0,
      active_orders: 0,
    });
  });
});

function getRedisDatabaseUrl(redisUrl: string, offset: number): string {
  const parsed = new URL(redisUrl);
  const currentDatabase = Number.parseInt(parsed.pathname.slice(1) || "0", 10);
  parsed.pathname = String(currentDatabase + offset);
  return parsed.toString();
}
