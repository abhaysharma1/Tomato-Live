import { describe, expect, it, vi } from "vitest";
import type { Redis } from "ioredis";
import type { Request, Response, NextFunction } from "express";
import { actorRateLimit } from "../src/shared/http/rate-limit.js";

describe("actor rate limit", () => {
  it("allows requests below the limit and publishes remaining quota", async () => {
    const redis = {
      eval: vi.fn().mockResolvedValue([3, 20_000]),
    } as unknown as Redis;
    const response = { setHeader: vi.fn() } as unknown as Response;
    const next = vi.fn() as NextFunction;
    const handler = actorRateLimit(redis, {
      limit: 5,
      windowMs: 60_000,
      namespace: "test",
    });

    await handler(
      { auth: { id: "actor-1", role: "RIDER" } } as unknown as Request,
      response,
      next,
    );

    expect(redis.eval).toHaveBeenCalledOnce();
    expect(response.setHeader).toHaveBeenCalledWith("RateLimit-Remaining", 2);
    expect(next).toHaveBeenCalledWith();
  });

  it("rejects requests over the limit", async () => {
    const redis = {
      eval: vi.fn().mockResolvedValue([6, 10_000]),
    } as unknown as Redis;
    const next = vi.fn() as NextFunction;
    const handler = actorRateLimit(redis, {
      limit: 5,
      windowMs: 60_000,
      namespace: "test",
    });

    await handler(
      { auth: { id: "actor-1", role: "RIDER" } } as unknown as Request,
      { setHeader: vi.fn() } as unknown as Response,
      next,
    );

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 429, code: "RATE_LIMITED" }),
    );
  });

  it("fails closed when Redis cannot enforce the limit", async () => {
    const redis = {
      eval: vi.fn().mockRejectedValue(new Error("offline")),
    } as unknown as Redis;
    const next = vi.fn() as NextFunction;
    const handler = actorRateLimit(redis, {
      limit: 5,
      windowMs: 60_000,
      namespace: "test",
    });

    await handler(
      { auth: { id: "actor-1", role: "RIDER" } } as unknown as Request,
      { setHeader: vi.fn() } as unknown as Response,
      next,
    );

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 503,
        code: "RATE_LIMIT_STORE_UNAVAILABLE",
      }),
    );
  });
});
