import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  boundedNumber,
  percentile,
  positiveInteger,
} from "./simulator-utils.js";

type Actor = { id: string; token: string; capacity?: number };
type Actors = {
  riders: Actor[];
  restaurants: Actor[];
  customers: Actor[];
};

const baseUrl = (process.env.SIM_BASE_URL ?? "http://localhost:3000").replace(
  /\/$/,
  "",
);
const orderCount = positiveInteger(process.env.SIM_ORDERS, 200);
const riderCount = positiveInteger(process.env.SIM_RIDERS, 100);
const capacity = positiveInteger(process.env.SIM_CAPACITY, 2);
const orderConcurrency = positiveInteger(process.env.SIM_ORDER_CONCURRENCY, 10);
const acceptPercent = boundedNumber(process.env.SIM_ACCEPT_PERCENT, 90, 0, 100);
const pingMs = positiveInteger(process.env.SIM_PING_MS, 5_000);
const travelMs = positiveInteger(process.env.SIM_TRAVEL_MS, 2_000);
const offlinePercent = boundedNumber(
  process.env.SIM_OFFLINE_PERCENT,
  0,
  0,
  100,
);
const noResponsePercent = boundedNumber(
  process.env.SIM_NO_RESPONSE_PERCENT,
  0,
  0,
  100,
);
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;
const near = {
  lat: Number(process.env.SIM_LAT ?? 37.7749),
  lng: Number(process.env.SIM_LNG ?? -122.4194),
};

if (!webhookSecret) {
  throw new Error("PAYMENT_WEBHOOK_SECRET must be set for the simulator");
}
if (riderCount > 100 || capacity > 10) {
  throw new Error(
    "Evaluator actor hook supports at most 100 riders and capacity 10",
  );
}

const stats = { requests: 0, errors: 0, completed: 0, accepted: 0 };
const latencies: number[] = [];
const orderIds: string[] = [];
const targetOrderIds = new Set<string>();
const acceptedOrderIds = new Set<string>();
const completedOrderIds = new Set<string>();
const startedAt = performance.now();

async function request<T>(
  path: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<T> {
  stats.requests += 1;
  const requestStarted = performance.now();
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
  });
  latencies.push(performance.now() - requestStarted);
  if (!response.ok) {
    stats.errors += 1;
    throw new Error(
      `${options.method ?? "GET"} ${path} returned ${response.status}`,
    );
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function pay(orderId: string, amount: number): Promise<void> {
  const body = JSON.stringify({
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: orderId, amount },
  });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac("sha256", webhookSecret!)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  await request("/api/payments/webhook", {
    method: "POST",
    body: JSON.parse(body) as unknown,
    headers: { "x-signature": `t=${timestamp},v1=${signature}` },
  });
}

async function main(): Promise<void> {
  const actors = await request<Actors>("/api/eval/actors", {
    method: "POST",
    body: {
      riders: riderCount,
      restaurants: 1,
      customers: Math.min(orderCount, 100),
      near,
      rider_capacity: capacity,
    },
  });
  const restaurant = actors.restaurants[0];
  if (!restaurant) throw new Error("Actor hook returned no restaurant");

  const riderTasks = actors.riders.map(async (rider, index) => {
    const offline = (index / actors.riders.length) * 100 < offlinePercent;
    const noResponse =
      !offline &&
      (index / actors.riders.length) * 100 < offlinePercent + noResponsePercent;
    let position = 0;
    while (stats.completed < orderCount) {
      if (!offline) {
        await request(`/api/riders/${rider.id}/location`, {
          method: "POST",
          token: rider.token,
          body: {
            lat: near.lat + Math.sin(position / 10) * 0.002,
            lng: near.lng + Math.cos(position / 10) * 0.002,
          },
        });
        position += 1;
      }
      if (!noResponse) {
        const result = await request<{
          offers: Array<{ offer_id: string; order_id: string }>;
        }>(`/api/riders/${rider.id}/offers`, { token: rider.token });
        for (const offer of result.offers) {
          if (!targetOrderIds.has(offer.order_id)) continue;
          if (Math.random() * 100 >= acceptPercent) continue;
          try {
            await request(
              `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
              {
                method: "POST",
                token: rider.token,
                body: {},
              },
            );
            acceptedOrderIds.add(offer.order_id);
            stats.accepted = acceptedOrderIds.size;
            await new Promise((resolve) => setTimeout(resolve, travelMs));
            await request(`/api/orders/${offer.order_id}/status`, {
              method: "POST",
              token: rider.token,
              body: { status: "PICKED_UP" },
            });
            await request(`/api/orders/${offer.order_id}/status`, {
              method: "POST",
              token: rider.token,
              body: { status: "DELIVERED" },
            });
            completedOrderIds.add(offer.order_id);
            stats.completed = completedOrderIds.size;
          } catch {
            // Another poller may have observed the same offer, or expiry may win.
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, pingMs));
    }
  });

  await mapWithConcurrency(orderCount, orderConcurrency, async (index) => {
    const customer = actors.customers[index % actors.customers.length];
    if (!customer) return;
    const total = 1_000 + index;
    const created = await request<{ id: string }>("/api/orders", {
      method: "POST",
      token: customer.token,
      headers: { "idempotency-key": randomUUID() },
      body: {
        restaurant_id: restaurant.id,
        delivery_location: { lat: near.lat + 0.001, lng: near.lng + 0.001 },
        total_minor: total,
      },
    });
    orderIds.push(created.id);
    targetOrderIds.add(created.id);
    await pay(created.id, total);
    await request(`/api/orders/${created.id}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: "ACCEPTED" },
    });
    await request(`/api/orders/${created.id}/status`, {
      method: "POST",
      token: restaurant.token,
      body: { status: "READY" },
    });
  });

  await Promise.all(riderTasks);
  const pool = new Pool({
    connectionString:
      process.env.SIM_DATABASE_URL ??
      "postgres://tomato:tomato_dev_only@localhost:5432/tomato_live",
  });
  let audit: {
    duplicate_assignments: number;
    capacity_violations: number;
    ready_unassigned: number;
    ready_to_offer_ms: { p50: number; p95: number; p99: number };
  };
  try {
    const result = await pool.query<{
      duplicate_assignments: string;
      capacity_violations: string;
      ready_unassigned: string;
      ready_offer_p50: number | null;
      ready_offer_p95: number | null;
      ready_offer_p99: number | null;
    }>(
      `WITH target_orders AS (
        SELECT id, ready_at FROM orders WHERE id = ANY($1::uuid[])
      ), first_offers AS (
        SELECT order_id, min(created_at) AS offered_at
          FROM dispatch_offers
         WHERE order_id = ANY($1::uuid[])
         GROUP BY order_id
      ), latencies AS (
        SELECT extract(epoch FROM (offers.offered_at - orders.ready_at)) * 1000 AS ms
          FROM target_orders orders
          JOIN first_offers offers ON offers.order_id = orders.id
         WHERE orders.ready_at IS NOT NULL
      )
      SELECT
        (SELECT count(*) FROM (
          SELECT order_id FROM dispatch_offers
           WHERE status = 'ACCEPTED' AND order_id = ANY($1::uuid[])
          GROUP BY order_id HAVING count(*) > 1
        ) duplicate_orders) AS duplicate_assignments,
        (SELECT count(*) FROM riders
          WHERE id = ANY($2::uuid[])
            AND reserved_slots + active_orders > capacity) AS capacity_violations,
        (SELECT count(*) FROM orders
          WHERE id = ANY($1::uuid[]) AND status = 'READY' AND rider_id IS NULL) AS ready_unassigned,
        (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FROM latencies) AS ready_offer_p50,
        (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) FROM latencies) AS ready_offer_p95,
        (SELECT percentile_cont(0.99) WITHIN GROUP (ORDER BY ms) FROM latencies) AS ready_offer_p99`,
      [orderIds, actors.riders.map((rider) => rider.id)],
    );
    const row = result.rows[0];
    audit = {
      duplicate_assignments: Number(row?.duplicate_assignments ?? 0),
      capacity_violations: Number(row?.capacity_violations ?? 0),
      ready_unassigned: Number(row?.ready_unassigned ?? 0),
      ready_to_offer_ms: {
        p50: Math.round(row?.ready_offer_p50 ?? 0),
        p95: Math.round(row?.ready_offer_p95 ?? 0),
        p99: Math.round(row?.ready_offer_p99 ?? 0),
      },
    };
  } finally {
    await pool.end();
  }
  const sortedLatency = [...latencies].sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      outcome: stats.errors ? "completed_with_errors" : "completed",
      config: {
        baseUrl,
        riders: riderCount,
        orders: orderCount,
        capacity,
        acceptPercent,
        offlinePercent,
        noResponsePercent,
      },
      stats: {
        ...stats,
        elapsed_seconds: Math.round((performance.now() - startedAt) / 1000),
        throughput_per_second:
          stats.completed / ((performance.now() - startedAt) / 1000),
        latency_ms: {
          p50: percentile(sortedLatency, 0.5),
          p95: percentile(sortedLatency, 0.95),
          p99: percentile(sortedLatency, 0.99),
        },
      },
      database_audit: audit,
    }),
  );
}

async function mapWithConcurrency(
  count: number,
  concurrency: number,
  task: (index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(count, concurrency) },
    async () => {
      while (next < count) {
        const index = next;
        next += 1;
        await task(index);
      }
    },
  );
  await Promise.all(workers);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Simulator failed");
  process.exitCode = 1;
});
