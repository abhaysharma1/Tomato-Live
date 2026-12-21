import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { OrderActor, OrderResponse, OrderStatus } from "./types.js";

export interface OrderRow extends QueryResultRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: string;
  dispatch_status: string;
  total_minor: string;
  created_at: Date | string;
  updated_at: Date | string;
  restaurant_user_id: string;
  rider_user_id: string | null;
}

export async function findOrder(
  pool: Pool,
  orderId: string,
): Promise<OrderRow | undefined> {
  const result = await pool.query<OrderRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
            o.payment_status, o.dispatch_status, o.total_minor::text,
            o.created_at, o.updated_at, restaurant.user_id AS restaurant_user_id,
            rider.user_id AS rider_user_id
       FROM orders o
       JOIN restaurants restaurant ON restaurant.id = o.restaurant_id
       LEFT JOIN riders rider ON rider.id = o.rider_id
      WHERE o.id = $1`,
    [orderId],
  );
  return result.rows[0];
}

export async function findOrderForUpdate(
  client: PoolClient,
  orderId: string,
): Promise<OrderRow | undefined> {
  const result = await client.query<OrderRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id, o.status,
            o.payment_status, o.dispatch_status, o.total_minor::text,
            o.created_at, o.updated_at, restaurant.user_id AS restaurant_user_id,
            rider.user_id AS rider_user_id
       FROM orders o
       JOIN restaurants restaurant ON restaurant.id = o.restaurant_id
       LEFT JOIN riders rider ON rider.id = o.rider_id
      WHERE o.id = $1
      FOR UPDATE OF o`,
    [orderId],
  );
  return result.rows[0];
}

export function toOrderResponse(row: OrderRow): OrderResponse {
  const total = Number(row.total_minor);
  if (!Number.isSafeInteger(total)) {
    throw new Error("Stored order total exceeds the safe JSON integer range");
  }
  return {
    id: row.id,
    status: row.status,
    total,
    payment_status: row.payment_status,
    dispatch_status: row.dispatch_status,
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
  };
}

export function canViewOrder(row: OrderRow, actor: OrderActor): boolean {
  return (
    actor.role === "ADMIN" ||
    (actor.role === "CUSTOMER" && row.customer_id === actor.id) ||
    (actor.role === "RESTAURANT" && row.restaurant_user_id === actor.id) ||
    (actor.role === "RIDER" && row.rider_user_id === actor.id)
  );
}

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}
