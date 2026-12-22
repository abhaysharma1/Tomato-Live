import type { Pool, PoolClient, QueryResultRow } from "pg";
import { randomUUID } from "node:crypto";

export interface DispatchOrder extends QueryResultRow {
  id: string;
  status: string;
  rider_id: string | null;
  restaurant_latitude: number;
  restaurant_longitude: number;
}

export interface LockedDispatchOrder extends QueryResultRow {
  id: string;
  status: string;
  rider_id: string | null;
}

export interface DispatchOffer extends QueryResultRow {
  id: string;
  expires_at: Date;
  rider_id: string;
}

export interface LockedOffer extends QueryResultRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: "PENDING" | "ACCEPTED" | "EXPIRED" | "DECLINED" | "CANCELLED";
  expires_at: Date;
}

export type DispatchAttemptReason =
  | "OFFER_CREATED"
  | "RIDER_AT_CAPACITY"
  | "RIDER_IN_COOLDOWN"
  | "RIDER_NOT_FOUND"
  | "NO_FRESH_CANDIDATE";

export async function findDispatchOrder(
  pool: Pool,
  orderId: string,
): Promise<DispatchOrder | undefined> {
  const result = await pool.query<DispatchOrder>(
    `SELECT o.id, o.status, o.rider_id,
            restaurant.latitude AS restaurant_latitude,
            restaurant.longitude AS restaurant_longitude
       FROM orders o
       JOIN restaurants restaurant ON restaurant.id = o.restaurant_id
      WHERE o.id = $1`,
    [orderId],
  );
  return result.rows[0];
}

export async function lockDispatchOrder(
  client: PoolClient,
  orderId: string,
): Promise<LockedDispatchOrder | undefined> {
  const result = await client.query<LockedDispatchOrder>(
    `SELECT id, status, rider_id
       FROM orders
      WHERE id = $1
      FOR UPDATE`,
    [orderId],
  );
  return result.rows[0];
}

export async function hasPendingOffer(
  client: PoolClient,
  orderId: string,
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1
       FROM dispatch_offers
      WHERE order_id = $1 AND status = 'PENDING'
      LIMIT 1`,
    [orderId],
  );
  return result.rowCount === 1;
}

export async function isRiderInCooldown(
  client: PoolClient,
  orderId: string,
  riderId: string,
  cooldownSeconds: number,
): Promise<boolean> {
  if (cooldownSeconds === 0) return false;
  const result = await client.query(
    `SELECT 1
       FROM dispatch_offers
      WHERE order_id = $1
        AND rider_id = $2
        AND status = 'EXPIRED'
        AND resolved_at > clock_timestamp() - ($3 * interval '1 second')
      LIMIT 1`,
    [orderId, riderId, cooldownSeconds],
  );
  return result.rowCount === 1;
}

export async function nextAttemptNumber(
  client: PoolClient,
  orderId: string,
): Promise<number> {
  const result = await client.query<{ next_attempt: number }>(
    `SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS next_attempt
       FROM dispatch_attempts
      WHERE order_id = $1`,
    [orderId],
  );
  const nextAttempt = result.rows[0]?.next_attempt;
  if (!nextAttempt) throw new Error("Dispatch attempt number was not returned");
  return nextAttempt;
}

export async function recordDispatchAttempt(
  client: PoolClient,
  input: {
    orderId: string;
    attemptNumber: number;
    radiusKm: number;
    riderId: string | null;
    reasonCode: DispatchAttemptReason;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dispatch_attempts
       (id, order_id, attempt_number, radius_km, candidate_rider_id, reason_code)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      randomUUID(),
      input.orderId,
      input.attemptNumber,
      input.radiusKm,
      input.riderId,
      input.reasonCode,
    ],
  );
}

export async function reserveRiderCapacity(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE riders
        SET reserved_slots = reserved_slots + 1,
            updated_at = clock_timestamp()
      WHERE id = $1 AND reserved_slots + active_orders < capacity
      RETURNING id`,
    [riderId],
  );
  return result.rowCount === 1;
}

export async function riderExists(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query("SELECT 1 FROM riders WHERE id = $1", [
    riderId,
  ]);
  return result.rowCount === 1;
}

export async function insertDispatchOffer(
  client: PoolClient,
  input: {
    offerId: string;
    orderId: string;
    riderId: string;
    attemptNumber: number;
  },
): Promise<DispatchOffer> {
  const result = await client.query<DispatchOffer>(
    `INSERT INTO dispatch_offers
       (id, order_id, rider_id, status, attempt_number, expires_at, reason_code)
     VALUES ($1, $2, $3, 'PENDING', $4,
             clock_timestamp() + interval '30 seconds', 'NEAREST_AVAILABLE')
     RETURNING id, expires_at, rider_id`,
    [input.offerId, input.orderId, input.riderId, input.attemptNumber],
  );
  const offer = result.rows[0];
  if (!offer) throw new Error("Inserted dispatch offer was not returned");
  return offer;
}

export async function markOrderOffered(
  client: PoolClient,
  orderId: string,
): Promise<void> {
  await client.query(
    `UPDATE orders
        SET dispatch_status = 'OFFERED', updated_at = clock_timestamp()
      WHERE id = $1`,
    [orderId],
  );
}

export async function insertOfferCreatedOutbox(
  client: PoolClient,
  input: { eventId: string; orderId: string; offerId: string; expiresAt: Date },
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events
       (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'ORDER', $2, 'OFFER_CREATED', $3::jsonb)`,
    [
      input.eventId,
      input.orderId,
      JSON.stringify({
        offer_id: input.offerId,
        order_id: input.orderId,
        expires_at: input.expiresAt.toISOString(),
      }),
    ],
  );
}

export async function findOfferOrderId(
  client: PoolClient,
  offerId: string,
): Promise<string | undefined> {
  const result = await client.query<{ order_id: string }>(
    "SELECT order_id FROM dispatch_offers WHERE id = $1",
    [offerId],
  );
  return result.rows[0]?.order_id;
}

export async function lockDispatchOffer(
  client: PoolClient,
  offerId: string,
  orderId: string,
): Promise<LockedOffer | undefined> {
  const result = await client.query<LockedOffer>(
    `SELECT id, order_id, rider_id, status, expires_at
       FROM dispatch_offers
      WHERE id = $1 AND order_id = $2
      FOR UPDATE`,
    [offerId, orderId],
  );
  return result.rows[0];
}

export async function lockDispatchRider(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query(
    "SELECT id FROM riders WHERE id = $1 FOR UPDATE",
    [riderId],
  );
  return result.rowCount === 1;
}

export async function isOfferExpired(
  client: PoolClient,
  offerId: string,
): Promise<boolean> {
  const result = await client.query<{ expired: boolean }>(
    `SELECT clock_timestamp() >= expires_at AS expired
       FROM dispatch_offers WHERE id = $1`,
    [offerId],
  );
  return result.rows[0]?.expired ?? true;
}

export async function convertReservationToActive(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE riders
        SET reserved_slots = reserved_slots - 1,
            active_orders = active_orders + 1,
            updated_at = clock_timestamp()
      WHERE id = $1
        AND reserved_slots > 0
        AND reserved_slots + active_orders <= capacity
      RETURNING id`,
    [riderId],
  );
  return result.rowCount === 1;
}

export async function releaseDispatchReservation(
  client: PoolClient,
  riderId: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE riders
        SET reserved_slots = reserved_slots - 1,
            updated_at = clock_timestamp()
      WHERE id = $1 AND reserved_slots > 0
      RETURNING id`,
    [riderId],
  );
  return result.rowCount === 1;
}

export async function acceptPendingOffer(
  client: PoolClient,
  offerId: string,
): Promise<void> {
  await client.query(
    `UPDATE dispatch_offers
        SET status = 'ACCEPTED', resolved_at = clock_timestamp()
      WHERE id = $1 AND status = 'PENDING'`,
    [offerId],
  );
}

export async function expirePendingOffer(
  client: PoolClient,
  offerId: string,
): Promise<void> {
  await client.query(
    `UPDATE dispatch_offers
        SET status = 'EXPIRED', resolved_at = clock_timestamp()
      WHERE id = $1 AND status = 'PENDING'`,
    [offerId],
  );
}

export async function assignOrderToRider(
  client: PoolClient,
  orderId: string,
  riderId: string,
): Promise<void> {
  await client.query(
    `UPDATE orders
        SET rider_id = $2, dispatch_status = 'ASSIGNED',
            updated_at = clock_timestamp()
      WHERE id = $1`,
    [orderId, riderId],
  );
}

export async function setReadyOrderWaiting(
  client: PoolClient,
  orderId: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE orders
        SET dispatch_status = 'WAITING', updated_at = clock_timestamp()
      WHERE id = $1 AND status = 'READY' AND rider_id IS NULL
      RETURNING id`,
    [orderId],
  );
  return result.rowCount === 1;
}

export async function insertDispatchLifecycleOutbox(
  client: PoolClient,
  input: {
    eventId: string;
    orderId: string;
    eventType: "ORDER_ASSIGNED" | "OFFER_EXPIRED";
    payload: Record<string, string>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events
       (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES ($1, 'ORDER', $2, $3, $4::jsonb)`,
    [
      input.eventId,
      input.orderId,
      input.eventType,
      JSON.stringify(input.payload),
    ],
  );
}

export async function listPendingOffers(
  pool: Pool,
  riderId: string,
): Promise<Array<{ offer_id: string; order_id: string }>> {
  const result = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
       FROM dispatch_offers
      WHERE rider_id = $1
        AND status = 'PENDING'
        AND expires_at > clock_timestamp()
      ORDER BY expires_at, id`,
    [riderId],
  );
  return result.rows;
}
