/* global __ENV, __VU, __ITER, console */
import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate } from "k6/metrics";
import crypto from "k6/crypto";
import { randomSeed } from "k6";

const baseUrl = (__ENV.TEST_API_BASE_URL || "http://127.0.0.1:3100").replace(
  /\/$/,
  "",
);
randomSeed(Number(__ENV.TEST_SEED || 42));
const duration = __ENV.TEST_LOAD_DURATION || "1m";
const orderRate = Number(__ENV.TEST_ORDER_RATE || 1);
const riderCount = Number(__ENV.TEST_ONLINE_RIDERS || 10);
const customerVus = Number(__ENV.TEST_CUSTOMER_VUS || 10);
const travelSeconds = Number(__ENV.TEST_TRAVEL_SECONDS || 2);
const webhookSecret = __ENV.TEST_WEBHOOK_SECRET || "";
const near = {
  lat: Number(__ENV.TEST_NEAR_LAT || 37.7749),
  lng: Number(__ENV.TEST_NEAR_LNG || -122.4194),
};
const orderAttempts = new Counter("logical_order_attempts");
const orderCreated = new Counter("logical_orders_created");
const orderPaid = new Counter("logical_orders_webhook_succeeded");
const orderReady = new Counter("logical_orders_ready");
const orderAssigned = new Counter("logical_orders_assigned");
const orderDelivered = new Counter("logical_orders_delivered");
const expectedOfferExpiry = new Counter("expected_offer_expiry");
const httpRequestEvents = new Counter("http_request_events");
const offerAcceptResponseCallback = http.expectedStatuses(200, 409);
const unexpectedStatus = new Rate("unexpected_http_status");

if (!webhookSecret) throw new Error("TEST_WEBHOOK_SECRET is required");
if (
  !Number.isInteger(orderRate) ||
  orderRate < 1 ||
  orderRate > 5 ||
  riderCount < 1 ||
  riderCount > 100 ||
  customerVus < 1 ||
  customerVus > 100
) {
  throw new Error("Load configuration exceeds the bounded local safety limits");
}

export const options = {
  scenarios: {
    customers: {
      executor: "constant-arrival-rate",
      exec: "customerArrival",
      rate: orderRate,
      timeUnit: "1s",
      duration,
      preAllocatedVUs: customerVus,
      maxVUs: customerVus,
      gracefulStop: "10s",
    },
    riders: {
      executor: "constant-vus",
      exec: "riderActivity",
      vus: riderCount,
      duration: __ENV.TEST_RIDER_DURATION || "3m",
      gracefulStop: "10s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.005"],
    dropped_iterations: ["count==0"],
    unexpected_http_status: ["rate<0.005"],
    http_req_duration: ["p(95)<300"],
  },
};

export function setup() {
  const response = http.post(
    `${baseUrl}/api/eval/actors`,
    JSON.stringify({
      riders: riderCount,
      restaurants: Math.min(50, customerVus),
      customers: Math.min(100, Math.max(customerVus, 1)),
      near,
      rider_capacity: 2,
    }),
    { headers: { "content-type": "application/json" }, timeout: "5s" },
  );
  check(response, {
    "evaluation actors provisioned": (res) => res.status === 201,
  });
  if (response.status !== 201) {
    throw new Error(`Actor provisioning failed with HTTP ${response.status}`);
  }
  const actors = response.json();
  if (
    !actors.riders?.length ||
    !actors.restaurants?.length ||
    !actors.customers?.length
  ) {
    throw new Error("Actor provisioning returned an incomplete actor set");
  }
  for (const rider of actors.riders) console.log(`TEST_RIDER_ID:${rider.id}`);
  return actors;
}

export function customerArrival(actors) {
  const bucket = `${Math.floor(Date.now() / 10_000) * 10}`;
  orderAttempts.add(1, { bucket });
  const customer = actors.customers[(__VU - 1) % actors.customers.length];
  const restaurant = actors.restaurants[(__VU - 1) % actors.restaurants.length];
  const total = 1_000 + (__ITER % 10_000);
  const created = http.post(
    `${baseUrl}/api/orders`,
    JSON.stringify({
      restaurant_id: restaurant.id,
      delivery_location: { lat: near.lat + 0.001, lng: near.lng + 0.001 },
      total_minor: total,
    }),
    {
      headers: {
        authorization: `Bearer ${customer.token}`,
        "content-type": "application/json",
        "idempotency-key": uniqueId(),
      },
      timeout: "5s",
      tags: { route: "POST /api/orders", role: "customer" },
    },
  );
  record(created, 201);
  if (created.status !== 201) return;
  const orderId = created.json("id");
  if (!orderId) return;
  console.log(`TEST_ORDER_ID:${orderId}`);
  console.log(`TEST_ORDER_OUTCOME:${orderId}:CREATED`);
  orderCreated.add(1);

  const webhook = JSON.stringify({
    id: uniqueId(),
    type: "payment.succeeded",
    data: { order_id: orderId, amount: total },
  });
  const timestamp = `${Math.floor(Date.now() / 1000)}`;
  const signature = crypto.hmac(
    "sha256",
    webhookSecret,
    `${timestamp}.${webhook}`,
    "hex",
  );
  const paid = http.post(`${baseUrl}/api/payments/webhook`, webhook, {
    headers: {
      "content-type": "application/json",
      "x-signature": `t=${timestamp},v1=${signature}`,
    },
    timeout: "5s",
    tags: { route: "POST /api/payments/webhook", role: "payment-test-hook" },
  });
  record(paid, 200);
  if (paid.status !== 200) return;
  orderPaid.add(1);
  console.log(`TEST_ORDER_OUTCOME:${orderId}:PAYMENT_SUCCEEDED`);

  const accepted = http.post(
    `${baseUrl}/api/orders/${orderId}/status`,
    JSON.stringify({ status: "ACCEPTED" }),
    actorRequest(restaurant.token),
  );
  record(accepted, 200);
  if (accepted.status !== 200) return;
  const ready = http.post(
    `${baseUrl}/api/orders/${orderId}/status`,
    JSON.stringify({ status: "READY" }),
    actorRequest(restaurant.token),
  );
  record(ready, 200);
  if (ready.status === 200) {
    orderReady.add(1);
    console.log(`TEST_ORDER_OUTCOME:${orderId}:READY`);
  }
}

export function riderActivity(actors) {
  const rider = actors.riders[(__VU - 1) % actors.riders.length];
  const angle =
    ((__VU - 1) / actors.riders.length) * Math.PI * 2 + __ITER * 0.03;
  const x = Math.cos(angle) * 0.001;
  const y = Math.sin(angle) * 0.001;
  const ping = http.post(
    `${baseUrl}/api/riders/${rider.id}/location`,
    JSON.stringify({ lat: near.lat + y, lng: near.lng + x }),
    actorRequest(rider.token),
  );
  record(ping, 204);

  const offers = http.get(`${baseUrl}/api/riders/${rider.id}/offers`, {
    headers: { authorization: `Bearer ${rider.token}` },
    timeout: "5s",
    tags: { route: "GET /api/riders/:id/offers", role: "rider" },
  });
  record(offers, 200);
  if (offers.status === 200) {
    for (const offer of offers.json("offers") || []) {
      const accepted = http.post(
        `${baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
        "{}",
        {
          ...actorRequest(rider.token),
          responseCallback: offerAcceptResponseCallback,
        },
      );
      if (accepted.status !== 200) {
        if (accepted.status === 409) {
          recordRequestSample();
          expectedOfferExpiry.add(1);
          continue;
        }
        record(accepted, 200);
        continue;
      }
      orderAssigned.add(1);
      console.log(`TEST_ORDER_OUTCOME:${offer.order_id}:ASSIGNED`);
      const pickup = http.post(
        `${baseUrl}/api/orders/${offer.order_id}/status`,
        JSON.stringify({ status: "PICKED_UP" }),
        actorRequest(rider.token),
      );
      record(pickup, 200);
      if (pickup.status !== 200) continue;
      sleep(travelSeconds);
      const delivery = http.post(
        `${baseUrl}/api/orders/${offer.order_id}/status`,
        JSON.stringify({ status: "DELIVERED" }),
        actorRequest(rider.token),
      );
      record(delivery, 200);
      if (delivery.status === 200) {
        orderDelivered.add(1);
        console.log(`TEST_ORDER_OUTCOME:${offer.order_id}:DELIVERED`);
      }
    }
  }
  sleep(5);
}

export function handleSummary(data) {
  return { "k6-summary.json": JSON.stringify(data, null, 2) };
}

function actorRequest(token) {
  return {
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    timeout: "5s",
  };
}

function record(response, expectedStatus) {
  recordRequestSample();
  const ok = response.status === expectedStatus;
  unexpectedStatus.add(ok ? 0 : 1);
  check(response, {
    [`HTTP ${expectedStatus}`]: () => ok,
  });
}

function recordRequestSample() {
  const bucket = `${Math.floor(Date.now() / 10_000) * 10}`;
  httpRequestEvents.add(1, { bucket });
}

function uniqueId() {
  return `${Date.now().toString(36)}-${__VU}-${__ITER}-${Math.random()
    .toString(36)
    .slice(2)}`;
}
