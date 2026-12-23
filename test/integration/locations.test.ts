import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Redis } from "ioredis";
import pino from "pino";
import type { Pool } from "pg";
import { loadEnvironment } from "../../src/config/env.js";
import { createApp } from "../../src/api/app.js";
import { issueToken } from "../../src/features/auth/tokens.js";
import {
  cleanupOfflineRiders,
  findNearestFreshRiders,
  latestLocationKey,
  riderGeoKey,
  riderLastSeenKey,
  updateRiderLocation,
} from "../../src/features/locations/service.js";

const testRedisUrl = process.env["TEST_REDIS_URL"];

describe.skipIf(!testRedisUrl)("rider locations in Redis", () => {
  let redis: Redis;
  const riderIds: string[] = [];
  const env = loadEnvironment({
    NODE_ENV: "test",
    JWT_SECRET: "test-secret-that-is-long-enough-for-locations",
  });

  beforeAll(async () => {
    if (!testRedisUrl) throw new Error("TEST_REDIS_URL is required");
    redis = new Redis(testRedisUrl);
    await redis.ping();
  });

  afterAll(async () => {
    if (riderIds.length > 0) {
      await redis.zrem(riderGeoKey, ...riderIds);
      await redis.zrem(riderLastSeenKey, ...riderIds);
      await redis.del(...riderIds.map(latestLocationKey));
    }
    await redis?.quit();
  });

  function riderToken(riderId: string): string {
    riderIds.push(riderId);
    return issueToken(
      { id: randomUUID(), role: "RIDER", rider_id: riderId },
      env,
    );
  }

  function appFor(
    token: string,
    databaseQuery: ReturnType<typeof vi.fn> = vi.fn(),
  ): ReturnType<typeof createApp> {
    return createApp({
      env,
      pool: { query: databaseQuery } as unknown as Pool,
      locationRedis: redis,
      logger: pino({ level: "silent" }),
    });
  }

  it("writes GEO, presence, and latest location atomically without SQL", async () => {
    const riderId = randomUUID();
    const token = riderToken(riderId);
    const databaseQuery = vi.fn();
    const app = appFor(token, databaseQuery);
    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 37.7, lng: -122.4, speed: 3.5, heading: 90 })
      .expect(204);

    const latest = await redis.hgetall(latestLocationKey(riderId));
    expect(latest).toMatchObject({
      lat: "37.7",
      lng: "-122.4",
      speed: "3.5",
      heading: "90",
    });
    expect(Number(latest["received_at"])).toBeGreaterThan(0);
    expect(await redis.zscore(riderLastSeenKey, riderId)).toBe(
      latest["received_at"],
    );
    const geo = await redis.geopos(riderGeoKey, riderId);
    expect(geo[0]).not.toBeNull();
    expect(databaseQuery).not.toHaveBeenCalled();
  });

  it("enforces rider resource ownership and validates coordinates", async () => {
    const riderId = randomUUID();
    const otherRiderId = randomUUID();
    const token = riderToken(riderId);
    riderIds.push(otherRiderId);
    const app = appFor(token);
    await request(app)
      .post(`/api/riders/${otherRiderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 37, lng: -122 })
      .expect(403);
    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 91, lng: -122 })
      .expect(400);
    expect(await redis.zscore(riderLastSeenKey, riderId)).toBeNull();
    expect(await redis.zscore(riderLastSeenKey, otherRiderId)).toBeNull();
  });

  it("enforces the configured per-actor location quota in Redis", async () => {
    const riderId = randomUUID();
    const actorId = randomUUID();
    const limitedEnv = loadEnvironment({
      NODE_ENV: "test",
      JWT_SECRET: "test-secret-that-is-long-enough-for-locations",
      RATE_LIMIT_LOCATION_REQUESTS: "12",
      RATE_LIMIT_WINDOW_SECONDS: "60",
    });
    const token = issueToken(
      { id: actorId, role: "RIDER", rider_id: riderId },
      limitedEnv,
    );
    const app = createApp({
      env: limitedEnv,
      pool: { query: vi.fn() } as unknown as Pool,
      locationRedis: redis,
      logger: pino({ level: "silent" }),
    });

    const first = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 37.7, lng: -122.4 })
      .expect(204);
    expect(first.headers["ratelimit-remaining"]).toBe("11");
    for (let count = 1; count < 12; count += 1) {
      await request(app)
        .post(`/api/riders/${riderId}/location`)
        .set("Authorization", `Bearer ${token}`)
        .send({ lat: 37.7, lng: -122.4 })
        .expect(204);
    }
    const second = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 37.7, lng: -122.4 })
      .expect(429);
    expect(second.body.error.code).toBe("RATE_LIMITED");
    await redis.del(`ratelimit:location:${actorId}`);
  });

  it("expands nearest search past stale close riders", async () => {
    const staleIds = Array.from({ length: 20 }, () => randomUUID());
    riderIds.push(...staleIds);
    const redisTime = await redis.time();
    const staleAt =
      Number(redisTime[0]) * 1000 +
      Math.floor(Number(redisTime[1]) / 1000) -
      61_000;
    for (const [index, riderId] of staleIds.entries()) {
      await redis.geoadd(riderGeoKey, (index + 1) * 0.0001, 0, riderId);
      await redis.zadd(riderLastSeenKey, staleAt, riderId);
    }
    const freshId = randomUUID();
    riderIds.push(freshId);
    await updateRiderLocation(redis, freshId, { lat: 0, lng: 0.004 });

    const candidates = await findNearestFreshRiders(redis, {
      lat: 0,
      lng: 0,
      radiusKm: 1,
      limit: 1,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.rider_id).toBe(freshId);
  });

  it("does not let stale cleanup delete a concurrent fresh ping", async () => {
    const riderId = randomUUID();
    riderIds.push(riderId);
    await updateRiderLocation(redis, riderId, { lat: 0, lng: 0 });
    const cutoff = Date.now() - 60_000;
    await redis.zadd(riderLastSeenKey, cutoff - 10_000, riderId);
    await Promise.all([
      cleanupOfflineRiders(redis, cutoff),
      updateRiderLocation(redis, riderId, { lat: 0.01, lng: 0.01 }),
    ]);
    expect(
      Number(await redis.zscore(riderLastSeenKey, riderId)),
    ).toBeGreaterThan(cutoff);
    expect((await redis.hgetall(latestLocationKey(riderId)))["lat"]).toBe(
      "0.01",
    );
    expect(await redis.geopos(riderGeoKey, riderId)).not.toEqual([null]);
  });

  it("returns unavailable when Redis location writes fail", async () => {
    const riderId = randomUUID();
    const token = riderToken(riderId);
    const failingRedis = {
      eval: vi.fn().mockRejectedValue(new Error("offline")),
    };
    const app = createApp({
      env,
      pool: { query: vi.fn() } as unknown as Pool,
      locationRedis: failingRedis as unknown as Redis,
      logger: pino({ level: "silent" }),
    });
    const result = await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set("Authorization", `Bearer ${token}`)
      .send({ lat: 0, lng: 0 })
      .expect(503);
    expect(result.body.error.code).toBe("RATE_LIMIT_STORE_UNAVAILABLE");
  });
});
