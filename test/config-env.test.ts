import { describe, expect, it } from "vitest";
import { loadEnvironment } from "../src/config/env.js";

describe("worker concurrency environment", () => {
  it("defaults each queue worker to one active job", () => {
    expect(loadEnvironment({ NODE_ENV: "test" })).toMatchObject({
      DISPATCH_WORKER_CONCURRENCY: 1,
      OFFER_EXPIRY_WORKER_CONCURRENCY: 1,
    });
  });

  it("accepts configured per-queue concurrency", () => {
    expect(
      loadEnvironment({
        NODE_ENV: "test",
        DISPATCH_WORKER_CONCURRENCY: "8",
        OFFER_EXPIRY_WORKER_CONCURRENCY: "3",
      }),
    ).toMatchObject({
      DISPATCH_WORKER_CONCURRENCY: 8,
      OFFER_EXPIRY_WORKER_CONCURRENCY: 3,
    });
  });

  it.each(["0", "51", "1.5", "not-a-number"])(
    "rejects invalid concurrency %s",
    (concurrency) => {
      expect(() =>
        loadEnvironment({
          NODE_ENV: "test",
          DISPATCH_WORKER_CONCURRENCY: concurrency,
        }),
      ).toThrow();
    },
  );
});
