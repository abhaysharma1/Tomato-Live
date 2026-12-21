import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AppError } from "../../shared/http/errors.js";
import type { PaymentResult, PaymentSucceededEvent } from "./types.js";

const maxTransactionAttempts = 3;
const transientPostgresCodes = new Set(["40001", "40P01"]);

interface LockedOrder {
  id: string;
  status: string;
  payment_status: string;
  total_minor: string;
}

interface PaymentRow {
  id: string;
  amount_minor: string;
  status: string;
}

export class PaymentsService {
  constructor(private readonly pool: Pool) {}

  async processSucceededEvent(
    event: PaymentSucceededEvent,
    rawBody: Buffer,
  ): Promise<PaymentResult> {
    const payloadHash = createHash("sha256").update(rawBody).digest();
    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const orderResult = await client.query<LockedOrder>(
          `SELECT id, status, payment_status, total_minor::text
             FROM orders
            WHERE id = $1
            FOR UPDATE`,
          [event.data.order_id],
        );
        const order = orderResult.rows[0];
        const eventOrderId = order?.id ?? null;
        const eventInsert = await this.insertEvent(
          client,
          event,
          eventOrderId,
          payloadHash,
        );
        if (!eventInsert) {
          await client.query("ROLLBACK");
          inTransaction = false;
          throw new AppError(
            409,
            "WEBHOOK_REPLAY",
            "Payment event ID has already been received",
          );
        }

        if (!order) {
          await this.rejectEvent(client, eventInsert.id);
          await client.query("COMMIT");
          inTransaction = false;
          throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
        }
        if (BigInt(event.data.amount) !== BigInt(order.total_minor)) {
          await this.rejectEvent(client, eventInsert.id);
          await client.query("COMMIT");
          inTransaction = false;
          throw new AppError(
            409,
            "PAYMENT_AMOUNT_MISMATCH",
            "Payment amount does not match the order total",
          );
        }

        const paymentResult = await client.query<PaymentRow>(
          `SELECT id, amount_minor::text, status
             FROM payments
            WHERE order_id = $1
            FOR UPDATE`,
          [order.id],
        );
        const payment = paymentResult.rows[0];
        if (
          order.payment_status !== "PENDING" ||
          (payment && payment.status !== "PENDING")
        ) {
          await this.rejectEvent(client, eventInsert.id);
          await client.query("COMMIT");
          inTransaction = false;
          throw new AppError(
            409,
            "PAYMENT_STATE_CONFLICT",
            "Order is not awaiting payment",
          );
        }
        if (
          payment &&
          BigInt(payment.amount_minor) !== BigInt(event.data.amount)
        ) {
          await this.rejectEvent(client, eventInsert.id);
          await client.query("COMMIT");
          inTransaction = false;
          throw new AppError(
            409,
            "PAYMENT_AMOUNT_MISMATCH",
            "Payment amount does not match the recorded payment",
          );
        }

        const paymentStatus =
          order.status === "CANCELLED" ? "REFUND_PENDING" : "SUCCEEDED";
        if (payment) {
          await client.query(
            `UPDATE payments
                SET status = $2, updated_at = clock_timestamp()
              WHERE id = $1`,
            [payment.id, paymentStatus],
          );
        } else {
          await client.query(
            `INSERT INTO payments (id, order_id, amount_minor, status)
             VALUES ($1, $2, $3, $4)`,
            [randomUUID(), order.id, event.data.amount, paymentStatus],
          );
        }
        await client.query(
          `UPDATE orders
              SET payment_status = $2, updated_at = clock_timestamp()
            WHERE id = $1`,
          [order.id, paymentStatus],
        );
        await client.query(
          `UPDATE payment_events
              SET processing_status = 'PROCESSED', processed_at = clock_timestamp()
            WHERE id = $1`,
          [eventInsert.id],
        );
        await client.query("COMMIT");
        inTransaction = false;
        return { orderId: order.id, paymentStatus };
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
      "Payment event could not be processed",
    );
  }

  private async insertEvent(
    client: PoolClient,
    event: PaymentSucceededEvent,
    orderId: string | null,
    payloadHash: Buffer,
  ): Promise<{ id: string } | undefined> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO payment_events
        (id, provider_event_id, event_type, order_id, amount_minor, payload_hash)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING id`,
      [
        randomUUID(),
        event.id,
        event.type,
        orderId,
        event.data.amount,
        payloadHash,
      ],
    );
    return result.rows[0];
  }

  private async rejectEvent(
    client: PoolClient,
    eventId: string,
  ): Promise<void> {
    await client.query(
      `UPDATE payment_events
          SET processing_status = 'REJECTED', processed_at = clock_timestamp()
        WHERE id = $1`,
      [eventId],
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
