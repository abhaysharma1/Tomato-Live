import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { getTrackingSnapshot } from "../../src/features/tracking/service.js";
import { TrackingHub } from "../../src/features/tracking/hub.js";

const order = {
  id: "f6034c13-52d6-492b-a4aa-18a1c841164a",
  customer_id: "customer",
  restaurant_id: "restaurant",
  rider_id: "rider",
  status: "PICKED_UP",
  payment_status: "SUCCEEDED",
  dispatch_status: "ASSIGNED",
  total_minor: "1200",
  created_at: new Date(),
  updated_at: new Date(),
  restaurant_user_id: "restaurant-user",
  rider_user_id: "rider-user",
  delivery_latitude: 37.8,
  delivery_longitude: -122.4,
};

describe("tracking snapshots", () => {
  it("calculates an approximate post-pickup ETA from a fresh rider position", async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [order] }),
    } as unknown as Pool;
    const redis = {
      hgetall: vi.fn().mockResolvedValue({
        lat: "37.7",
        lng: "-122.4",
        received_at: String(Date.now()),
      }),
      zscore: vi.fn().mockResolvedValue(String(Date.now())),
      sadd: vi.fn().mockResolvedValue(1),
      expire: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;
    const result = await getTrackingSnapshot(
      pool,
      redis,
      order.id,
      { id: order.customer_id, role: "CUSTOMER" },
      1.3,
      25,
    );
    expect(result).toMatchObject({
      order_id: order.id,
      status: "PICKED_UP",
      stale: false,
      approximate: true,
    });
    expect(result.eta_seconds).toBeGreaterThan(0);
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it("marks a silent rider stale and omits ETA", async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [order] }),
    } as unknown as Pool;
    const redis = {
      hgetall: vi.fn().mockResolvedValue({}),
      zscore: vi.fn().mockResolvedValue(String(Date.now() - 61_000)),
      sadd: vi.fn().mockResolvedValue(1),
      expire: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;
    const result = await getTrackingSnapshot(
      pool,
      redis,
      order.id,
      {
        id: order.customer_id,
        role: "CUSTOMER",
      },
      1.3,
      25,
    );
    expect(result.stale).toBe(true);
    expect(result.eta_seconds).toBeNull();
  });

  it("rejects a caller who does not own or participate in the order", async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [order] }),
    } as unknown as Pool;
    const redis = {} as Redis;
    await expect(
      getTrackingSnapshot(
        pool,
        redis,
        order.id,
        { id: "other", role: "CUSTOMER" },
        1.3,
        25,
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
  });

  it("fans Pub/Sub messages to local listeners and unsubscribes on cleanup", async () => {
    const callbacks = new Map<
      string,
      (channel: string, message: string) => void
    >();
    const redis = {
      duplicate: (): Redis =>
        ({
          on: (
            _event: string,
            callback: (channel: string, message: string) => void,
          ) => callbacks.set("message", callback),
          subscribe: vi.fn().mockResolvedValue(1),
          unsubscribe: vi.fn().mockResolvedValue(1),
          quit: vi.fn().mockResolvedValue("OK"),
        }) as unknown as Redis,
    } as unknown as Redis;
    const hub = new TrackingHub(redis);
    const listener = vi.fn();
    const unsubscribe = await hub.listen("tracking:test", listener);
    callbacks.get("message")?.("tracking:test", "event-data");
    expect(listener).toHaveBeenCalledWith("event-data");
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    await hub.close();
  });
});
