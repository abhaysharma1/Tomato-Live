import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AppError } from "../../shared/http/errors.js";
import {
  canViewOrder,
  findOrder,
  findOrderForUpdate,
  lockOrderOffers,
  lockRiders,
  releaseActiveOrder,
  releaseReservedSlot,
  resolveOrderOffer,
  toOrderResponse,
} from "./repository.js";
import type {
  OrderActor,
  OrderResponse,
  OrderStatus,
  CreateOrderInput,
} from "./types.js";

const maxTransactionAttempts = 3;
const transientPostgresCodes = new Set(["40001", "40P01"]);

interface IdempotencyRow {
  request_hash: Buffer;
  response_status: number;
  response_body: OrderResponse;
}

export class OrdersService {
  constructor(private readonly pool: Pool) {}

  async createOrder(
    actor: OrderActor,
    idempotencyKey: string,
    input: CreateOrderInput,
  ): Promise<{ status: number; body: OrderResponse }> {
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          restaurant_id: input.restaurant_id.toLowerCase(),
          delivery_location: {
            lat: input.delivery_location.lat,
            lng: input.delivery_location.lng,
          },
          total_minor: input.total_minor,
        }),
      )
      .digest();

    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const restaurant = await client.query(
          "SELECT id FROM restaurants WHERE id = $1 FOR KEY SHARE",
          [input.restaurant_id],
        );
        if (restaurant.rowCount !== 1) {
          throw new AppError(
            404,
            "RESTAURANT_NOT_FOUND",
            "Restaurant was not found",
          );
        }
        const orderId = randomUUID();
        const insertedOrder = await client.query<{
          created_at: Date;
          updated_at: Date;
        }>(
          `INSERT INTO orders
            (id, customer_id, restaurant_id, status, payment_status, dispatch_status,
             delivery_latitude, delivery_longitude, total_minor)
           VALUES ($1, $2, $3, 'PLACED', 'PENDING', 'NOT_READY', $4, $5, $6)
           RETURNING created_at, updated_at`,
          [
            orderId,
            actor.id,
            input.restaurant_id,
            input.delivery_location.lat,
            input.delivery_location.lng,
            input.total_minor,
          ],
        );
        const timestamps = insertedOrder.rows[0];
        if (!timestamps)
          throw new Error("Inserted order timestamps are missing");
        const responseBody: OrderResponse = {
          id: orderId,
          status: "PLACED",
          total: input.total_minor,
          payment_status: "PENDING",
          dispatch_status: "NOT_READY",
          created_at: timestamps.created_at.toISOString(),
          updated_at: timestamps.updated_at.toISOString(),
        };
        await client.query(
          `INSERT INTO order_status_history
            (id, order_id, actor_user_id, from_status, to_status)
           VALUES ($1, $2, $3, NULL, 'PLACED')`,
          [randomUUID(), orderId, actor.id],
        );
        const keyInsert = await client.query(
          `INSERT INTO idempotency_keys
            (id, customer_id, idempotency_key, request_hash, order_id, response_status, response_body)
           VALUES ($1, $2, $3, $4, $5, 201, $6::jsonb)
           ON CONFLICT (customer_id, idempotency_key) DO NOTHING
           RETURNING id`,
          [
            randomUUID(),
            actor.id,
            idempotencyKey,
            requestHash,
            orderId,
            JSON.stringify(responseBody),
          ],
        );

        if (keyInsert.rowCount === 0) {
          await client.query("ROLLBACK");
          inTransaction = false;
          const existing = await this.findIdempotency(
            client,
            actor.id,
            idempotencyKey,
          );
          if (!existing) continue;
          if (!existing.request_hash.equals(requestHash)) {
            throw new AppError(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used with a different request",
            );
          }
          return {
            status: existing.response_status,
            body: existing.response_body,
          };
        }

        await client.query("COMMIT");
        inTransaction = false;
        return { status: 201, body: responseBody };
      } catch (error) {
        if (inTransaction)
          await client.query("ROLLBACK").catch(() => undefined);
        if (
          isTransientPostgresError(error) &&
          attempt + 1 < maxTransactionAttempts
        ) {
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
    throw new AppError(
      503,
      "TRANSACTION_RETRY_EXHAUSTED",
      "Order creation could not be completed",
    );
  }

  async getOrder(orderId: string, actor: OrderActor): Promise<OrderResponse> {
    const row = await findOrder(this.pool, orderId);
    if (!row) throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
    if (!canViewOrder(row, actor)) {
      throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
    }
    return toOrderResponse(row);
  }

  async updateStatus(
    orderId: string,
    actor: OrderActor,
    nextStatus: OrderStatus,
  ): Promise<OrderResponse> {
    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const row = await findOrderForUpdate(client, orderId);
        if (!row)
          throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
        if (!canViewOrder(row, actor)) {
          throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
        }
        if (row.status === nextStatus) {
          await client.query("COMMIT");
          inTransaction = false;
          return toOrderResponse(row);
        }
        this.assertTransition(row, actor, nextStatus);
        if (nextStatus === "CANCELLED" || nextStatus === "DELIVERED") {
          const offers = await lockOrderOffers(client, orderId);
          await lockRiders(client, [
            ...(row.rider_id ? [row.rider_id] : []),
            ...offers.map((offer) => offer.rider_id),
          ]);
          if (nextStatus === "CANCELLED") {
            for (const offer of offers) {
              if (offer.status === "PENDING") {
                await releaseReservedSlot(client, offer.rider_id);
              } else {
                await releaseActiveOrder(client, offer.rider_id);
              }
              await resolveOrderOffer(client, offer.id, "CANCELLED");
            }
            if (
              row.rider_id &&
              !offers.some(
                (offer) =>
                  offer.status === "ACCEPTED" &&
                  offer.rider_id === row.rider_id,
              )
            ) {
              await releaseActiveOrder(client, row.rider_id);
            }
          } else if (row.rider_id) {
            await releaseActiveOrder(client, row.rider_id);
          }
        }
        if (nextStatus === "CANCELLED" && row.payment_status === "SUCCEEDED") {
          const payment = await client.query<{ id: string; status: string }>(
            `SELECT id, status FROM payments WHERE order_id = $1 FOR UPDATE`,
            [orderId],
          );
          if (payment.rows[0]?.status === "SUCCEEDED") {
            await client.query(
              `UPDATE payments
                  SET status = 'REFUND_PENDING', updated_at = clock_timestamp()
                WHERE id = $1`,
              [payment.rows[0].id],
            );
          }
        }
        const updated = await client.query(
          `UPDATE orders
            SET status = $2,
                payment_status = CASE
                  WHEN $2 = 'CANCELLED' AND payment_status = 'SUCCEEDED'
                    THEN 'REFUND_PENDING'
                  ELSE payment_status
                END,
                 dispatch_status = CASE
                   WHEN $2 = 'READY' THEN 'WAITING'
                   WHEN $2 = 'CANCELLED' THEN 'CANCELLED'
                   ELSE dispatch_status
                 END,
                 rider_id = CASE WHEN $2 = 'CANCELLED' THEN NULL ELSE rider_id END,
                accepted_at = CASE WHEN $2 = 'ACCEPTED' THEN clock_timestamp() ELSE accepted_at END,
                ready_at = CASE WHEN $2 = 'READY' THEN clock_timestamp() ELSE ready_at END,
                picked_up_at = CASE WHEN $2 = 'PICKED_UP' THEN clock_timestamp() ELSE picked_up_at END,
                delivered_at = CASE WHEN $2 = 'DELIVERED' THEN clock_timestamp() ELSE delivered_at END,
                cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN clock_timestamp() ELSE cancelled_at END,
                updated_at = clock_timestamp()
          WHERE id = $1
          RETURNING id`,
          [orderId, nextStatus],
        );
        if (updated.rowCount !== 1) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
        }
        await client.query(
          `INSERT INTO order_status_history
          (id, order_id, actor_user_id, from_status, to_status)
         VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), orderId, actor.id, row.status, nextStatus],
        );
        if (nextStatus === "READY") {
          await client.query(
            `INSERT INTO outbox_events
            (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES ($1, 'ORDER', $2, 'ORDER_READY', $3::jsonb)`,
            [randomUUID(), orderId, JSON.stringify({ order_id: orderId })],
          );
        }
        await client.query(
          `INSERT INTO outbox_events
             (id, aggregate_type, aggregate_id, event_type, payload)
           VALUES ($1, 'ORDER', $2, 'ORDER_STATUS_CHANGED', $3::jsonb)`,
          [
            randomUUID(),
            orderId,
            JSON.stringify({
              order_id: orderId,
              rider_id: row.rider_id,
              status: nextStatus,
            }),
          ],
        );
        const refreshed = await findOrderForUpdate(client, orderId);
        if (!refreshed) throw new Error("Updated order could not be reloaded");
        await client.query("COMMIT");
        inTransaction = false;
        return toOrderResponse(refreshed);
      } catch (error) {
        if (inTransaction)
          await client.query("ROLLBACK").catch(() => undefined);
        if (
          isTransientPostgresError(error) &&
          attempt + 1 < maxTransactionAttempts
        ) {
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
    throw new AppError(
      503,
      "TRANSACTION_RETRY_EXHAUSTED",
      "Order status could not be updated",
    );
  }

  private async findIdempotency(
    client: PoolClient,
    customerId: string,
    key: string,
  ): Promise<IdempotencyRow | undefined> {
    const result = await client.query<IdempotencyRow>(
      `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
        WHERE customer_id = $1 AND idempotency_key = $2`,
      [customerId, key],
    );
    return result.rows[0];
  }

  private assertTransition(
    row: Awaited<ReturnType<typeof findOrderForUpdate>> & {},
    actor: OrderActor,
    nextStatus: OrderStatus,
  ): void {
    if (nextStatus === "CANCELLED") {
      const customerCanCancel =
        actor.role === "CUSTOMER" &&
        row.customer_id === actor.id &&
        row.status === "PLACED";
      const restaurantCanCancel =
        actor.role === "RESTAURANT" &&
        row.restaurant_user_id === actor.id &&
        ["PLACED", "ACCEPTED", "READY"].includes(row.status);
      const adminCanCancel =
        actor.role === "ADMIN" &&
        ["PLACED", "ACCEPTED", "READY"].includes(row.status);
      if (customerCanCancel || restaurantCanCancel || adminCanCancel) return;
      throw new AppError(
        409,
        "ILLEGAL_TRANSITION",
        "Order cannot be cancelled in its current state",
      );
    }

    if (
      nextStatus === "ACCEPTED" &&
      actor.role === "RESTAURANT" &&
      row.restaurant_user_id === actor.id &&
      row.status === "PLACED"
    ) {
      if (row.payment_status !== "SUCCEEDED") {
        throw new AppError(
          409,
          "PAYMENT_REQUIRED",
          "Payment must succeed before restaurant acceptance",
        );
      }
      return;
    }
    if (
      nextStatus === "READY" &&
      actor.role === "RESTAURANT" &&
      row.restaurant_user_id === actor.id &&
      row.status === "ACCEPTED"
    ) {
      return;
    }
    if (
      nextStatus === "PICKED_UP" &&
      actor.role === "RIDER" &&
      row.rider_user_id === actor.id &&
      row.status === "READY"
    ) {
      return;
    }
    if (
      nextStatus === "DELIVERED" &&
      actor.role === "RIDER" &&
      row.rider_user_id === actor.id &&
      row.status === "PICKED_UP"
    ) {
      return;
    }
    throw new AppError(
      409,
      "ILLEGAL_TRANSITION",
      "Order status transition is not allowed",
    );
  }
}

function isTransientPostgresError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    transientPostgresCodes.has(error.code)
  );
}
