import { performance } from "node:perf_hooks";
import { Router } from "express";
import { z } from "zod";
import type { Redis } from "ioredis";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth, requireRole } from "../auth/middleware.js";
import type { AuthenticatedRequest } from "../auth/types.js";
import { updateRiderLocation } from "./service.js";
import { actorRateLimit } from "../../shared/http/rate-limit.js";

const locationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  speed: z.number().finite().min(0).max(100).optional(),
  heading: z.number().finite().min(0).lt(360).optional(),
});

export function locationRoutes(redis: Redis, env: Environment): Router {
  const router = Router();
  router.post(
    "/:riderId/location",
    requireAuth(env),
    requireRole("RIDER"),
    ...(env.RATE_LIMIT_ENABLED
      ? [
          actorRateLimit(redis, {
            limit: env.RATE_LIMIT_LOCATION_REQUESTS,
            windowMs: env.RATE_LIMIT_WINDOW_SECONDS * 1000,
            namespace: "location",
          }),
        ]
      : []),
    async (request, response) => {
      const riderId = parseRiderId(request.params["riderId"]);
      const actor = (request as AuthenticatedRequest).auth;
      if (!actor) {
        throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
      }
      if (actor.rider_id !== riderId) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Rider location access is not permitted",
        );
      }
      const parsed = locationSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "INVALID_INPUT", "Location payload is invalid");
      }
      const location = {
        lat: parsed.data.lat,
        lng: parsed.data.lng,
        ...(parsed.data.speed !== undefined
          ? { speed: parsed.data.speed }
          : {}),
        ...(parsed.data.heading !== undefined
          ? { heading: parsed.data.heading }
          : {}),
      };
      const startedAt = performance.now();
      const receivedAt = await updateRiderLocation(redis, riderId, location);
      try {
        const orderIds = await redis.smembers(
          `tracking:rider-orders:${riderId}`,
        );
        const event = JSON.stringify({
          event: "rider.location",
          data: {
            rider_id: riderId,
            timestamp: new Date(receivedAt).toISOString(),
            location: { lat: location.lat, lng: location.lng },
          },
        });
        await Promise.all(
          orderIds.map((orderId) =>
            redis.publish(`tracking:order:${orderId}`, event),
          ),
        );
      } catch {
        request.log.warn(
          { rider_id: riderId, outcome: "tracking_fanout_failed" },
          "rider location fanout failed",
        );
      }
      if (receivedAt % 60_000 < 5_000) {
        request.log.debug(
          {
            rider_id: riderId,
            outcome: "location_updated",
            elapsed_ms: Math.round(performance.now() - startedAt),
            received_at: new Date(receivedAt).toISOString(),
          },
          "rider location updated",
        );
      }
      response.sendStatus(204);
    },
  );
  return router;
}

function parseRiderId(value: string | string[] | undefined): string {
  const id = typeof value === "string" ? value : undefined;
  if (
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    throw new AppError(400, "INVALID_RIDER_ID", "Rider ID must be a UUID");
  }
  return id;
}
