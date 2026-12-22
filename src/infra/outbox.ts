import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Logger } from "pino";
import type { Redis } from "ioredis";
import type { QueueSet } from "./queues.js";

interface OutboxEvent {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
}

const leaseSeconds = 60;
const batchSize = 50;

export class OutboxPublisher {
  constructor(
    private readonly pool: Pool,
    private readonly queues: QueueSet,
    private readonly logger: Logger,
    private readonly trackingRedis?: Redis,
  ) {}

  async publishBatch(): Promise<number> {
    const client = await this.pool.connect();
    let events: OutboxEvent[];
    try {
      await client.query("BEGIN");
      const claimed = await client.query<OutboxEvent>(
        `WITH candidates AS (
           SELECT id
             FROM outbox_events
            WHERE published_at IS NULL
              AND available_at <= clock_timestamp()
              AND (lease_until IS NULL OR lease_until <= clock_timestamp())
            ORDER BY available_at, created_at, id
            FOR UPDATE SKIP LOCKED
            LIMIT $1
         )
         UPDATE outbox_events AS event
            SET lease_until = clock_timestamp() + ($2 * interval '1 second'),
                attempt_count = event.attempt_count + 1
           FROM candidates
          WHERE event.id = candidates.id
         RETURNING event.id, event.aggregate_type, event.aggregate_id,
                   event.event_type, event.payload`,
        [batchSize, leaseSeconds],
      );
      events = claimed.rows;
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    let published = 0;
    for (const event of events) {
      const startedAt = Date.now();
      try {
        await this.enqueue(event);
        await this.pool.query(
          `UPDATE outbox_events
              SET published_at = clock_timestamp(), lease_until = NULL,
                  last_error_code = NULL
            WHERE id = $1 AND published_at IS NULL`,
          [event.id],
        );
        published += 1;
        this.logger.info(
          {
            event_id: event.id,
            order_id:
              event.aggregate_type === "ORDER" ? event.aggregate_id : undefined,
            event_type: event.event_type,
            outcome: "published",
            elapsed_ms: Date.now() - startedAt,
          },
          "outbox event published",
        );
      } catch (error) {
        const errorCode = getErrorCode(error);
        await this.pool.query(
          `UPDATE outbox_events
              SET lease_until = NULL, last_error_code = $2,
                  available_at = clock_timestamp() + interval '1 second'
            WHERE id = $1 AND published_at IS NULL`,
          [event.id, errorCode],
        );
        this.logger.error(
          {
            event_id: event.id,
            event_type: event.event_type,
            outcome: "publish_failed",
            error_code: errorCode,
            elapsed_ms: Date.now() - startedAt,
          },
          "outbox event enqueue failed",
        );
      }
    }
    return published;
  }

  private async enqueue(event: OutboxEvent): Promise<void> {
    if (event.event_type === "ORDER_READY") {
      const orderId = requiredString(event.payload["order_id"], "order_id");
      await this.queues.dispatch.add(
        "dispatch-order",
        {
          order_id: orderId,
          event_id: event.id,
          reason: "ORDER_READY",
          attempt: 0,
        },
        { jobId: event.id },
      );
      return;
    }
    if (event.event_type === "OFFER_CREATED") {
      const offerId = requiredString(event.payload["offer_id"], "offer_id");
      const orderId = requiredString(event.payload["order_id"], "order_id");
      const expiresAt = requiredString(
        event.payload["expires_at"],
        "expires_at",
      );
      const timestamp = Date.parse(expiresAt);
      if (!Number.isFinite(timestamp)) throw new Error("INVALID_EXPIRES_AT");
      await this.queues.offerExpiry.add(
        "expire-offer",
        {
          offer_id: offerId,
          order_id: orderId,
          event_id: event.id,
          expires_at: expiresAt,
        },
        { jobId: event.id, delay: Math.max(0, timestamp - Date.now()) },
      );
      return;
    }
    if (event.event_type === "OFFER_EXPIRED") {
      const orderId = requiredString(event.payload["order_id"], "order_id");
      await this.queues.dispatch.add(
        "dispatch-order",
        {
          order_id: orderId,
          event_id: event.id,
          reason: "RETRY",
          attempt: 0,
        },
        { jobId: event.id },
      );
      return;
    }
    if (
      event.event_type === "ORDER_ASSIGNED" ||
      event.event_type === "ORDER_STATUS_CHANGED"
    ) {
      if (this.trackingRedis) {
        const riderId = event.payload["rider_id"];
        const status = event.payload["status"];
        if (typeof riderId === "string") {
          if (event.event_type === "ORDER_ASSIGNED") {
            await this.trackingRedis.sadd(
              `tracking:rider-orders:${riderId}`,
              event.aggregate_id,
            );
            await this.trackingRedis.expire(
              `tracking:rider-orders:${riderId}`,
              86_400,
            );
          } else if (status === "DELIVERED" || status === "CANCELLED") {
            await this.trackingRedis.srem(
              `tracking:rider-orders:${riderId}`,
              event.aggregate_id,
            );
          }
        }
      }
      if (this.trackingRedis) {
        await this.trackingRedis.publish(
          `tracking:order:${event.aggregate_id}`,
          JSON.stringify({
            event:
              event.event_type === "ORDER_ASSIGNED"
                ? "tracking.snapshot"
                : "order.status",
            data: {
              order_id: event.aggregate_id,
              timestamp: new Date().toISOString(),
              ...(event.payload as Record<string, unknown>),
            },
          }),
        );
      }
      await this.queues.maintenance.add(
        "tracking-notification",
        {
          event_id: event.id,
          event_type: event.event_type,
          aggregate_id: event.aggregate_id,
          payload: event.payload,
        },
        { jobId: event.id },
      );
      return;
    }
    throw new Error("UNSUPPORTED_OUTBOX_EVENT");
  }
}

export async function reconcileDurableWork(
  pool: Pool,
  queues: QueueSet,
  logger: Logger,
): Promise<void> {
  const readyOrders = await pool.query<{ id: string }>(
    `SELECT id
       FROM orders
      WHERE status = 'READY' AND rider_id IS NULL
      ORDER BY ready_at, id
      LIMIT 500`,
  );
  for (const { id } of readyOrders.rows) {
    await queues.dispatch.add(
      "dispatch-order",
      {
        order_id: id,
        event_id: randomUUID(),
        reason: "RECONCILIATION",
        attempt: 0,
      },
      {
        jobId: `reconcile-${id}-${Math.floor(Date.now() / 30_000)}`,
      },
    );
  }
  const expiredOffers = await pool.query<{
    id: string;
    order_id: string;
    expires_at: Date;
  }>(
    `SELECT id, order_id, expires_at
       FROM dispatch_offers
      WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
      ORDER BY expires_at, id
      LIMIT 500`,
  );
  for (const offer of expiredOffers.rows) {
    await queues.offerExpiry.add(
      "expire-offer",
      {
        offer_id: offer.id,
        order_id: offer.order_id,
        event_id: randomUUID(),
        expires_at: offer.expires_at.toISOString(),
      },
      {
        jobId: `reconcile-${offer.id}-${Math.floor(Date.now() / 30_000)}`,
      },
    );
  }
  logger.info(
    {
      ready_orders: readyOrders.rowCount ?? 0,
      expired_offers: expiredOffers.rowCount ?? 0,
      outcome: "reconciled",
    },
    "durable work reconciled",
  );
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`INVALID_${name.toUpperCase()}`);
  }
  return value;
}

function getErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code.slice(0, 100);
  }
  if (error instanceof Error && error.message.startsWith("INVALID_")) {
    return error.message;
  }
  return "QUEUE_UNAVAILABLE";
}
