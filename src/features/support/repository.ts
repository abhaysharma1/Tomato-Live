import type { Pool } from "pg";
import { AppError } from "../../shared/http/errors.js";
import { canViewOrder, findOrder } from "../orders/repository.js";
import type { OrderActor } from "../orders/types.js";
import type { SupportDispatchDetails, SupportOrderDetails } from "./types.js";

export async function findAuthorizedSupportOrder(
  pool: Pool,
  orderId: string,
  actor: OrderActor,
): Promise<SupportOrderDetails> {
  const order = await findOrder(pool, orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
  }
  if (!canViewOrder(order, actor)) {
    throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
  }
  const result = await pool.query<{
    accepted_at: Date | null;
    ready_at: Date | null;
    picked_up_at: Date | null;
  }>(
    `SELECT accepted_at, ready_at, picked_up_at
       FROM orders
      WHERE id = $1`,
    [orderId],
  );
  const timestamps = result.rows[0];
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    dispatch_status: order.dispatch_status,
    rider_assigned: order.rider_id !== null,
    created_at: toIso(order.created_at),
    accepted_at: timestamps?.accepted_at ? toIso(timestamps.accepted_at) : null,
    ready_at: timestamps?.ready_at ? toIso(timestamps.ready_at) : null,
    picked_up_at: timestamps?.picked_up_at
      ? toIso(timestamps.picked_up_at)
      : null,
  };
}

export async function findAuthorizedDispatchDetails(
  pool: Pool,
  orderId: string,
  actor: OrderActor,
): Promise<SupportDispatchDetails> {
  const order = await findOrder(pool, orderId);
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
  }
  if (!canViewOrder(order, actor)) {
    throw new AppError(403, "FORBIDDEN", "Order access is not permitted");
  }
  const [attempts, offers, assignment] = await Promise.all([
    pool.query<{ reason_code: string; count: number }>(
      `SELECT reason_code, count(*)::int AS count
         FROM dispatch_attempts
        WHERE order_id = $1
        GROUP BY reason_code
        ORDER BY reason_code`,
      [orderId],
    ),
    pool.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count
         FROM dispatch_offers
        WHERE order_id = $1
        GROUP BY status
        ORDER BY status`,
      [orderId],
    ),
    pool.query<{ rider_assigned_at: Date | null }>(
      `SELECT resolved_at AS rider_assigned_at
         FROM dispatch_offers
        WHERE order_id = $1 AND status = 'ACCEPTED'
        ORDER BY resolved_at DESC
        LIMIT 1`,
      [orderId],
    ),
  ]);
  return {
    dispatch_status: order.dispatch_status,
    rider_assigned_at: assignment.rows[0]?.rider_assigned_at
      ? toIso(assignment.rows[0].rider_assigned_at)
      : null,
    attempts: attempts.rows,
    offers: offers.rows,
  };
}

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}
