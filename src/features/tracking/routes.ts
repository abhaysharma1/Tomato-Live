import { Router } from "express";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth } from "../auth/middleware.js";
import type { AuthenticatedRequest } from "../auth/types.js";
import { getTrackingSnapshot, trackingChannel } from "./service.js";
import type { TrackingHub } from "./hub.js";

export function trackingRoutes(
  pool: Pool,
  redis: Redis,
  env: Environment,
  hub: TrackingHub,
): Router {
  const router = Router();
  router.get("/:orderId/track", requireAuth(env), async (request, response) => {
    const orderId = request.params["orderId"];
    if (typeof orderId !== "string" || !isUuid(orderId)) {
      throw new AppError(400, "INVALID_ORDER_ID", "Order ID must be a UUID");
    }
    const actor = (request as AuthenticatedRequest).auth;
    if (!actor)
      throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
    await getTrackingSnapshot(
      pool,
      redis,
      orderId,
      actor,
      env.ETA_ROAD_MULTIPLIER,
      env.ETA_AVERAGE_SPEED_KPH,
    );
    const channel = trackingChannel(orderId);
    let pushEvent: ((event: string, data: unknown) => void) | null = null;
    let bufferedMessages: string[] = [];
    const unsubscribe = await hub.listen(channel, (message) => {
      if (!pushEvent) {
        bufferedMessages.push(message);
        if (bufferedMessages.length > 32)
          bufferedMessages = bufferedMessages.slice(-32);
        return;
      }
      try {
        const event = JSON.parse(message) as { event: string; data: unknown };
        pushEvent(event.event, event.data);
      } catch {
        // Ignore malformed, non-authoritative Redis messages.
      }
    });

    response.status(200);
    response.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    let closed = false;
    let pending: string[] = [];
    let writing = false;

    const write = (event: string, data: unknown): void => {
      if (closed) return;
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      if (writing) {
        pending.push(frame);
        if (pending.length > 32) pending = pending.slice(-32);
        return;
      }
      writing = !response.write(frame); // buffer status indication. False: Buffer has space write Directly. True: Buffer doesn't have space write into pending
    };
    pushEvent = write;
    for (const message of bufferedMessages) {
      try {
        const event = JSON.parse(message) as { event: string; data: unknown };
        write(event.event, event.data);
      } catch {
        // Ignore malformed, non-authoritative Redis messages.
      }
    }
    bufferedMessages = [];

    response.on("drain", () => {
      writing = false;
      while (pending.length && !writing && !closed) {
        const item = pending.shift();
        writing = !response.write(item ?? "");
      }
    });

    const snapshot = async (): Promise<void> => {
      const data = await getTrackingSnapshot(
        pool,
        redis,
        orderId,
        actor,
        env.ETA_ROAD_MULTIPLIER,
        env.ETA_AVERAGE_SPEED_KPH,
      );
      write("tracking.snapshot", data);
      if (data.status === "DELIVERED" || data.status === "CANCELLED")
        clearInterval(reconcile);
    };
    const heartbeat = setInterval(() => {
      if (!closed) response.write(": heartbeat\n\n");
    }, 15_000);
    const reconcile = setInterval(
      () => void snapshot().catch(() => undefined),
      30_000,
    );
    response.once("close", () => {
      closed = true;
      clearInterval(heartbeat);
      clearInterval(reconcile);
      pending = [];
      unsubscribe();
    });
    try {
      await snapshot();
    } catch {
      closed = true;
      clearInterval(heartbeat);
      clearInterval(reconcile);
      unsubscribe();
      response.end();
      return;
    }
  });
  return router;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}
