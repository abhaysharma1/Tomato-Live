import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { OrderActor } from "../orders/types.js";
import {
  canViewOrder,
  findOrder,
  toOrderResponse,
} from "../orders/repository.js";
import {
  latestLocationKey,
  riderOfflineAfterMs,
} from "../locations/service.js";
import { AppError } from "../../shared/http/errors.js";

export const trackingChannel = (orderId: string): string =>
  `tracking:order:${orderId}`;
export const riderOrdersKey = (riderId: string): string =>
  `tracking:rider-orders:${riderId}`;

export interface TrackingSnapshot {
  order_id: string;
  status: string;
  timestamp: string;
  rider_location: { lat: number; lng: number; received_at: string } | null;
  stale: boolean;
  eta_seconds: number | null;
  approximate: true;
}

export async function getTrackingSnapshot(
  pool: Pool,
  redis: Redis,
  orderId: string,
  actor: OrderActor,
  roadMultiplier: number,
  averageSpeedKph: number,
): Promise<TrackingSnapshot> {
  const order = await findOrder(pool, orderId);
  if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
  if (!canViewOrder(order, actor)) {
    throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
  }
  const now = Date.now();
  let riderLocation: TrackingSnapshot["rider_location"] = null;
  let stale = true;
  let eta: number | null = null;
  if (order.rider_id) {
    const [location, score] = await Promise.all([
      redis.hgetall(latestLocationKey(order.rider_id)),
      redis.zscore("riders:last_seen", order.rider_id),
    ]);
    const receivedAt = Number(location["received_at"]);
    stale =
      score === null ||
      Number(score) <= now - riderOfflineAfterMs ||
      !Number.isFinite(receivedAt);
    if (Number.isFinite(receivedAt) && location["lat"] && location["lng"]) {
      riderLocation = {
        lat: Number(location["lat"]),
        lng: Number(location["lng"]),
        received_at: new Date(receivedAt).toISOString(),
      };
    }
    if (order.status === "DELIVERED") eta = 0;
    else if (!stale && riderLocation) {
      const destination = {
        lat: Number(order.delivery_latitude),
        lng: Number(order.delivery_longitude),
      };
      const riderToCustomer =
        distanceKm(riderLocation, destination) * roadMultiplier;
      let distance = riderToCustomer;
      if (order.status !== "PICKED_UP") {
        const restaurant = await pool.query<{
          latitude: number;
          longitude: number;
        }>(`SELECT latitude, longitude FROM restaurants WHERE id = $1`, [
          order.restaurant_id,
        ]);
        const point = restaurant.rows[0];
        if (point) {
          const restaurantPoint = { lat: point.latitude, lng: point.longitude };
          distance =
            (distanceKm(riderLocation, restaurantPoint) +
              distanceKm(restaurantPoint, destination)) *
            roadMultiplier;
        }
      }
      const pickupBuffer = order.status === "PICKED_UP" ? 0 : 300;
      eta = Math.max(
        0,
        Math.round((distance / averageSpeedKph) * 3600 + pickupBuffer),
      );
    }
    await redis.sadd(riderOrdersKey(order.rider_id), orderId);
    await redis.expire(riderOrdersKey(order.rider_id), 86_400);
  } else if (order.status === "DELIVERED") {
    eta = 0;
  }
  const response = toOrderResponse(order);
  return {
    order_id: orderId,
    status: response.status,
    timestamp: new Date(now).toISOString(),
    rider_location: riderLocation,
    stale,
    eta_seconds: eta,
    approximate: true,
  };
}

function distanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const radians = (degrees: number): number => (degrees * Math.PI) / 180;
  const latDelta = radians(b.lat - a.lat);
  const lngDelta = radians(b.lng - a.lng);
  const value =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(radians(a.lat)) *
      Math.cos(radians(b.lat)) *
      Math.sin(lngDelta / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}
