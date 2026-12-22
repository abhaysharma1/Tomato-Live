import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

/* global __ENV, __VU */
const failures = new Counter("dispatch_api_failures");
const latency = new Trend("dispatch_api_ms", true);
const baseUrl = __ENV.BASE_URL || "http://localhost:3000";
const vus = Number(__ENV.VUS || 100);

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  scenarios: {
    offers_polling: {
      executor: "constant-vus",
      vus: Number(__ENV.VUS || 100),
      duration: __ENV.DURATION || "2m",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    dispatch_api_ms: ["p(95)<1000"],
  },
};

export function setup() {
  const response = http.post(
    `${baseUrl}/api/eval/actors`,
    JSON.stringify({
      riders: Math.min(vus, 100),
      restaurants: 0,
      customers: 0,
      near: { lat: 37.7749, lng: -122.4194 },
      rider_capacity: 2,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
  if (response.status !== 201) {
    throw new Error(`Actor provisioning returned ${response.status}`);
  }
  return response.json();
}

export default function (data) {
  const riders = data.riders;
  const rider = riders[(__VU - 1) % riders.length];
  const response = http.get(`${baseUrl}/api/riders/${rider.id}/offers`, {
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  latency.add(response.timings.duration);
  if (
    !check(response, {
      "offers endpoint responds": (res) => res.status === 200,
    })
  ) {
    failures.add(1);
  }
  sleep(1);
}
