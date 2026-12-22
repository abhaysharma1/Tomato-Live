import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { ApiClient } from "../helpers/api-client.js";
import { readTestConfig } from "../config.js";
import { auditRun } from "../verification/database-checks.js";

const liveEnabled = process.env["TEST_RUN_LIVE_E2E"] === "true";

type Actor = { id: string; token: string; capacity?: number };
type Actors = {
  riders: Actor[];
  restaurants: Actor[];
  customers: Actor[];
};
type Order = { id: string; status: string; total: number };

describe.skipIf(!liveEnabled)("live supported lifecycle", () => {
  it("fulfills an order through the real API, webhook, worker and rider APIs", async () => {
    const config = readTestConfig();
    const api = new ApiClient(config.apiBaseUrl, config.requestTimeoutMs);
    const near = {
      lat: Number(process.env["TEST_NEAR_LAT"] ?? 37.7749),
      lng: Number(process.env["TEST_NEAR_LNG"] ?? -122.4194),
    };
    const actorsResponse = await api.request<Actors>("/api/eval/actors", {
      method: "POST",
      body: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near,
        rider_capacity: 1,
      },
    });
    expect(actorsResponse.status).toBe(201);
    const rider = actorsResponse.body?.riders[0];
    const restaurant = actorsResponse.body?.restaurants[0];
    const customer = actorsResponse.body?.customers[0];
    expect(rider).toBeDefined();
    expect(restaurant).toBeDefined();
    expect(customer).toBeDefined();
    if (!rider || !restaurant || !customer) {
      throw new Error("Evaluation hook did not return the requested actors");
    }

    const location = await api.request<void>(
      `/api/riders/${rider.id}/location`,
      {
        method: "POST",
        token: rider.token,
        body: { lat: near.lat, lng: near.lng },
      },
    );
    expect(location.status).toBe(204);

    const total = 2_341;
    const orderResponse = await api.request<Order>("/api/orders", {
      method: "POST",
      token: customer.token,
      headers: { "idempotency-key": randomUUID() },
      body: {
        restaurant_id: restaurant.id,
        delivery_location: { lat: near.lat + 0.001, lng: near.lng + 0.001 },
        total_minor: total,
      },
    });
    expect(orderResponse.status).toBe(201);
    const orderId = orderResponse.body?.id;
    expect(orderId).toBeTruthy();
    if (!orderId) throw new Error("Order creation returned no ID");

    const webhookBody = JSON.stringify({
      id: randomUUID(),
      type: "payment.succeeded",
      data: { order_id: orderId, amount: total },
    });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHmac("sha256", config.webhookSecret)
      .update(`${timestamp}.${webhookBody}`)
      .digest("hex");
    const payment = await api.request<{ received: boolean }>(
      "/api/payments/webhook",
      {
        method: "POST",
        headers: { "x-signature": `t=${timestamp},v1=${signature}` },
        body: JSON.parse(webhookBody) as unknown,
      },
    );
    expect(payment.status).toBe(200);

    for (const status of ["ACCEPTED", "READY"] as const) {
      const result = await api.request<Order>(`/api/orders/${orderId}/status`, {
        method: "POST",
        token: restaurant.token,
        body: { status },
      });
      expect(result.status).toBe(200);
      expect(result.body?.status).toBe(status);
    }

    const offer = await waitForOffer(api, rider, orderId);
    const accepted = await api.request<{ dispatch_status: string }>(
      `/api/riders/${rider.id}/offers/${offer}/accept`,
      { method: "POST", token: rider.token, body: {} },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body?.dispatch_status).toBe("ASSIGNED");

    const pickup = await api.request<Order>(`/api/orders/${orderId}/status`, {
      method: "POST",
      token: rider.token,
      body: { status: "PICKED_UP" },
    });
    expect(pickup.status).toBe(200);
    expect(pickup.body?.status).toBe("PICKED_UP");

    const movedLocation = await api.request<void>(
      `/api/riders/${rider.id}/location`,
      {
        method: "POST",
        token: rider.token,
        body: { lat: near.lat + 0.0005, lng: near.lng + 0.0005 },
      },
    );
    expect(movedLocation.status).toBe(204);
    await expectTrackingSnapshot(config.apiBaseUrl, orderId, customer.token);

    const delivery = await api.request<Order>(`/api/orders/${orderId}/status`, {
      method: "POST",
      token: rider.token,
      body: { status: "DELIVERED" },
    });
    expect(delivery.status).toBe(200);
    expect(delivery.body?.status).toBe("DELIVERED");
    const finalOrder = await api.request<Order>(`/api/orders/${orderId}`, {
      token: customer.token,
    });
    expect(finalOrder.status).toBe(200);
    expect(finalOrder.body).toMatchObject({
      id: orderId,
      status: "DELIVERED",
      total,
      payment_status: "SUCCEEDED",
      dispatch_status: "ASSIGNED",
    });
    const auditPool = new Pool({
      connectionString: config.databaseUrl,
      max: 1,
      connectionTimeoutMillis: config.requestTimeoutMs,
    });
    try {
      const checks = await auditRun(auditPool, {
        orderIds: [orderId],
        riderIds: [rider.id],
      });
      expect(checks.map((check) => check.outcome)).toEqual(
        checks.map(() => "PASS"),
      );
    } finally {
      await auditPool.end();
    }
  }, 120_000);
});

async function waitForOffer(
  api: ApiClient,
  rider: Actor,
  orderId: string,
): Promise<string> {
  // The worker reconciles durable ready orders periodically, so dispatch can
  // legitimately take one reconciliation interval before the offer is queued.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const response = await api.request<{
      offers: Array<{ offer_id: string; order_id: string }>;
    }>(`/api/riders/${rider.id}/offers`, { token: rider.token });
    const offer = response.body?.offers.find(
      (item) => item.order_id === orderId,
    );
    if (offer) return offer.offer_id;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Worker did not create a rider offer within 90 seconds");
}

async function expectTrackingSnapshot(
  baseUrl: string,
  orderId: string,
  token: string,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(
      new URL(`/api/orders/${orderId}/track`, `${baseUrl}/`),
      {
        headers: { authorization: `Bearer ${token}` },
        signal: controller.signal,
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("SSE response has no readable body");
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: tracking.snapshot")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain("event: tracking.snapshot");
    await reader.cancel();
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
