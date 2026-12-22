import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import pino from "pino";
import request from "supertest";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { runMigrations } from "../../src/db/migrate.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];
const testRedisUrl = process.env["TEST_REDIS_URL"];

describe.skipIf(!testDatabaseUrl || !testRedisUrl)(
  "tracking across API replicas",
  () => {
    let adminPool: Pool;
    let pool: Pool;
    let redis: Redis;
    let schemaName: string;
    let servers: Server[] = [];
    const env = loadEnvironment({
      NODE_ENV: "test",
      ENABLE_EVAL_ENDPOINTS: "true",
      JWT_SECRET: "test-secret-that-is-long-enough-for-tracking-replicas",
    });

    beforeAll(async () => {
      if (!testDatabaseUrl || !testRedisUrl) {
        throw new Error("TEST_DATABASE_URL and TEST_REDIS_URL are required");
      }
      adminPool = new Pool({ connectionString: testDatabaseUrl });
      schemaName = `tomato_tracking_test_${randomUUID().replaceAll("-", "")}`;
      await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
      pool = new Pool({
        connectionString: testDatabaseUrl,
        options: `-c search_path=${schemaName}`,
      });
      await runMigrations(pool);
      redis = new Redis(testRedisUrl);
      await redis.ping();
    });

    afterAll(async () => {
      for (const server of servers) server.closeAllConnections();
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      await redis?.quit();
      await pool?.end();
      if (schemaName) {
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      }
      await adminPool?.end();
    });

    it("fans an event to two API replicas and reconnects with a fresh snapshot", async () => {
      const actors = await request(
        createApp({
          env,
          pool,
          locationRedis: redis,
          logger: pino({ level: "silent" }),
        }),
      )
        .post("/api/eval/actors")
        .send({
          riders: 0,
          restaurants: 1,
          customers: 1,
          near: { lat: 37.7, lng: -122.4 },
          rider_capacity: 2,
        })
        .expect(201);
      const customer = actors.body.customers[0] as {
        id: string;
        token: string;
      };
      const restaurant = actors.body.restaurants[0] as { id: string };
      const orderId = randomUUID();
      await pool.query(
        `INSERT INTO orders
             (id, customer_id, restaurant_id, status, dispatch_status,
              delivery_latitude, delivery_longitude, total_minor)
           VALUES ($1, $2, $3, 'READY', 'WAITING', 37.71, -122.41, 1234)`,
        [orderId, customer.id, restaurant.id],
      );

      const replicaA = createServer(
        createApp({
          env,
          pool,
          locationRedis: redis,
          logger: pino({ level: "silent" }),
        }),
      );
      const replicaB = createServer(
        createApp({
          env,
          pool,
          locationRedis: redis,
          logger: pino({ level: "silent" }),
        }),
      );
      servers = [replicaA, replicaB];
      const urls = await Promise.all([listen(replicaA), listen(replicaB)]);
      const first = await openStream(urls[0] ?? "", orderId, customer.token);
      const second = await openStream(urls[1] ?? "", orderId, customer.token);
      expect((await first.next()).event).toBe("tracking.snapshot");
      expect((await second.next()).event).toBe("tracking.snapshot");

      await redis.publish(
        `tracking:order:${orderId}`,
        JSON.stringify({
          event: "order.status",
          data: {
            order_id: orderId,
            timestamp: new Date().toISOString(),
            status: "READY",
          },
        }),
      );
      expect((await first.next()).event).toBe("order.status");
      expect((await second.next()).event).toBe("order.status");

      await first.close();
      await second.close();
      await pool.query(
        `UPDATE orders SET status = 'DELIVERED', delivered_at = clock_timestamp()
            WHERE id = $1`,
        [orderId],
      );
      const reconnected = await openStream(
        urls[0] ?? "",
        orderId,
        customer.token,
      );
      const freshSnapshot = await reconnected.next();
      expect(freshSnapshot.event).toBe("tracking.snapshot");
      expect(JSON.parse(freshSnapshot.data)).toMatchObject({
        order_id: orderId,
        status: "DELIVERED",
        eta_seconds: 0,
      });
      await reconnected.close();
    }, 30_000);
  },
);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test HTTP server did not bind a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function openStream(
  baseUrl: string,
  orderId: string,
  token: string,
): Promise<{
  next: () => Promise<{ event: string; data: string }>;
  close: () => Promise<void>;
}> {
  const response = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok || !response.body) {
    throw new Error(`Tracking stream failed with status ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    next: async (): Promise<{ event: string; data: string }> => {
      while (!buffered.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) {
          throw new Error("SSE stream closed before an event arrived");
        }
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const end = buffered.indexOf("\n\n");
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      const event = frame.match(/^event: (.+)$/m)?.[1];
      const data = frame.match(/^data: (.+)$/m)?.[1];
      if (!event || !data) throw new Error("Malformed SSE event frame");
      return { event, data };
    },
    close: async (): Promise<void> => {
      await reader.cancel();
    },
  };
}
