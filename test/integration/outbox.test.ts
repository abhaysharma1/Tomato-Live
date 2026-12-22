import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import pino from "pino";
import { runMigrations } from "../../src/db/migrate.js";
import { OutboxPublisher } from "../../src/infra/outbox.js";
import { createQueues, queueNames } from "../../src/infra/queues.js";
import { reconcileDurableWork } from "../../src/infra/outbox.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];
const testRedisUrl = process.env["TEST_REDIS_URL"];

describe.skipIf(!testDatabaseUrl || !testRedisUrl)(
  "transactional outbox and BullMQ",
  () => {
    let adminPool: Pool;
    let pool: Pool;
    let redis: Redis;
    let schemaName: string;
    let queues: ReturnType<typeof createQueues>;
    const logger = pino({ level: "silent" });

    beforeAll(async () => {
      if (!testDatabaseUrl || !testRedisUrl) {
        throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required");
      }
      adminPool = new Pool({ connectionString: testDatabaseUrl });
      schemaName = `tomato_outbox_test_${randomUUID().replaceAll("-", "")}`;
      await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
      pool = new Pool({
        connectionString: testDatabaseUrl,
        options: `-c search_path=${schemaName}`,
      });
      await runMigrations(pool);
      redis = new Redis(testRedisUrl, { maxRetriesPerRequest: null });
      await redis.ping();
      queues = createQueues(redis, logger);
    });

    afterAll(async () => {
      await queues?.close();
      await redis?.quit();
      await pool?.end();
      if (schemaName) {
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      }
      await adminPool?.end();
    });

    it("publishes a committed READY event and safely redelivers it", async () => {
      const eventId = randomUUID();
      const orderId = randomUUID();
      await pool.query(
        `INSERT INTO outbox_events
          (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, 'ORDER', $2, 'ORDER_READY', $3::jsonb)`,
        [eventId, orderId, JSON.stringify({ order_id: orderId })],
      );

      const publisher = new OutboxPublisher(pool, queues, logger);
      expect(await publisher.publishBatch()).toBe(1);
      const firstJob = await queues.dispatch.getJob(eventId);
      expect(firstJob?.data).toEqual({
        order_id: orderId,
        event_id: eventId,
        reason: "ORDER_READY",
        attempt: 0,
      });
      const published = await pool.query(
        "SELECT published_at FROM outbox_events WHERE id = $1",
        [eventId],
      );
      expect(published.rows[0]?.published_at).not.toBeNull();

      await pool.query(
        `UPDATE outbox_events
            SET published_at = NULL, lease_until = NULL
          WHERE id = $1`,
        [eventId],
      );
      expect(await publisher.publishBatch()).toBe(1);
      expect(await queues.dispatch.getJob(eventId)).toBeDefined();
      expect(
        await redis.hget(`bull:${queueNames.dispatch}:${eventId}`, "name"),
      ).toBe("dispatch-order");
    });

    it("claims unpublished events with non-blocking multi-worker locks", async () => {
      const eventIds = Array.from({ length: 8 }, () => randomUUID());
      await pool.query(
        `INSERT INTO outbox_events
          (id, aggregate_type, aggregate_id, event_type, payload)
         SELECT id, 'ORDER', id, 'ORDER_READY',
                jsonb_build_object('order_id', id::text)
           FROM unnest($1::uuid[]) AS id`,
        [eventIds],
      );
      const publishers = [
        new OutboxPublisher(pool, queues, logger),
        new OutboxPublisher(pool, queues, logger),
      ];
      const counts = await Promise.all(
        publishers.map((publisher) => publisher.publishBatch()),
      );
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(8);
      const result = await pool.query(
        `SELECT count(*)::int AS count
           FROM outbox_events
          WHERE id = ANY($1::uuid[]) AND published_at IS NOT NULL`,
        [eventIds],
      );
      expect(result.rows[0]?.count).toBe(8);
    });

    it("enqueues OFFER_CREATED at its persisted expiry time", async () => {
      const eventId = randomUUID();
      const orderId = randomUUID();
      const offerId = randomUUID();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      await pool.query(
        `INSERT INTO outbox_events
          (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, 'OFFER', $2, 'OFFER_CREATED', $3::jsonb)`,
        [
          eventId,
          offerId,
          JSON.stringify({
            offer_id: offerId,
            order_id: orderId,
            expires_at: expiresAt,
          }),
        ],
      );
      const publisher = new OutboxPublisher(pool, queues, logger);
      expect(await publisher.publishBatch()).toBe(1);
      const job = await queues.offerExpiry.getJob(eventId);
      expect(job?.data).toMatchObject({
        offer_id: offerId,
        order_id: orderId,
        expires_at: expiresAt,
      });
      expect(job?.opts.delay).toBeGreaterThan(0);
    });

    it("enqueues dispatch after an OFFER_EXPIRED event", async () => {
      const eventId = randomUUID();
      const orderId = randomUUID();
      await pool.query(
        `INSERT INTO outbox_events
          (id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, 'ORDER', $2, 'OFFER_EXPIRED', $3::jsonb)`,
        [eventId, orderId, JSON.stringify({ order_id: orderId })],
      );
      const publisher = new OutboxPublisher(pool, queues, logger);
      expect(await publisher.publishBatch()).toBe(1);
      expect((await queues.dispatch.getJob(eventId))?.data).toEqual({
        order_id: orderId,
        event_id: eventId,
        reason: "RETRY",
        attempt: 0,
      });
    });

    it("reconciles READY orders and already-expired pending offers", async () => {
      const customerId = randomUUID();
      const restaurantUserId = randomUUID();
      const restaurantId = randomUUID();
      const orderId = randomUUID();
      const riderUserId = randomUUID();
      const riderId = randomUUID();
      const expiredOrderId = randomUUID();
      const offerId = randomUUID();

      await pool.query(
        `INSERT INTO users (id, role, display_name)
         VALUES ($1, 'CUSTOMER', 'reconcile customer'),
                ($2, 'RESTAURANT', 'reconcile restaurant'),
                ($3, 'RIDER', 'reconcile rider')`,
        [customerId, restaurantUserId, riderUserId],
      );
      await pool.query(
        `INSERT INTO restaurants (id, user_id, name, latitude, longitude)
         VALUES ($1, $2, 'reconcile restaurant', 0, 0)`,
        [restaurantId, restaurantUserId],
      );
      await pool.query(
        `INSERT INTO riders (id, user_id, capacity)
         VALUES ($1, $2, 1)`,
        [riderId, riderUserId],
      );
      await pool.query(
        `INSERT INTO orders
          (id, customer_id, restaurant_id, status, dispatch_status,
           delivery_latitude, delivery_longitude, total_minor)
         VALUES ($1, $2, $3, 'READY', 'WAITING', 0, 0, 100),
                ($4, $2, $3, 'READY', 'OFFERED', 0, 0, 100)`,
        [orderId, customerId, restaurantId, expiredOrderId],
      );
      await pool.query(
        `INSERT INTO dispatch_offers
          (id, order_id, rider_id, status, attempt_number, expires_at)
         VALUES ($1, $2, $3, 'PENDING', 1, clock_timestamp() - interval '1 minute')`,
        [offerId, expiredOrderId, riderId],
      );

      await reconcileDurableWork(pool, queues, logger);
      const timeBucket = Math.floor(Date.now() / 30_000);
      const dispatchJob = await queues.dispatch.getJob(
        `reconcile-${orderId}-${timeBucket}`,
      );
      const expiryJob = await queues.offerExpiry.getJob(
        `reconcile-${offerId}-${timeBucket}`,
      );
      expect(dispatchJob?.data.order_id).toBe(orderId);
      expect(expiryJob?.data.offer_id).toBe(offerId);
      expect(expiryJob?.opts.delay ?? 0).toBe(0);
    });
  },
);
