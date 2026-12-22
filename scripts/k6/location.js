import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

/* global __ENV, __VU */
const failures = new Counter("location_failures");
const latency = new Trend("location_ingestion_ms", true);
const baseUrl = __ENV.BASE_URL || "http://localhost:3000";
const vus = Number(__ENV.VUS || 100);

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  scenarios: {
    location_ingestion: {
      executor: "constant-vus",
      vus: Number(__ENV.VUS || 100),
      duration: __ENV.DURATION || "2m",
      exec: "locationPing",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    location_ingestion_ms: ["p(95)<1000"],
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

export function locationPing(data) {
  const riders = data.riders;
  const rider = riders[(__VU - 1) % riders.length];
  const response = http.post(
    `${baseUrl}/api/riders/${rider.id}/location`,
    JSON.stringify({ lat: 37.7749, lng: -122.4194 }),
    {
      headers: {
        Authorization: `Bearer ${rider.token}`,
        "Content-Type": "application/json",
      },
    },
  );
  latency.add(response.timings.duration);
  if (!check(response, { "location accepted": (res) => res.status === 204 })) {
    failures.add(1);
  }
  sleep(5);
}
