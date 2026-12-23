import type { RequestHandler } from "express";
import type { Redis } from "ioredis";
import { AppError } from "./errors.js";
import type { AuthenticatedRequest } from "../../features/auth/types.js";

const consumeScript = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

export function actorRateLimit(
  redis: Redis,
  options: { limit: number; windowMs: number; namespace: string },
): RequestHandler {
  return async (request, response, next) => {
    const actor = (request as AuthenticatedRequest).auth;
    if (!actor) {
      next(new AppError(401, "UNAUTHORIZED", "Authentication is required"));
      return;
    }
    try {
      const key = `ratelimit:${options.namespace}:${actor.id}`;
      const result = (await redis.eval(
        consumeScript,
        1,
        key,
        String(options.windowMs),
      )) as [number | string, number | string];
      const count = Number(result[0]);
      const ttl = Math.max(0, Number(result[1]));
      response.setHeader("RateLimit-Limit", options.limit);
      response.setHeader(
        "RateLimit-Remaining",
        Math.max(0, options.limit - count),
      );
      response.setHeader("RateLimit-Reset", Math.ceil(ttl / 1000));
      if (count > options.limit) {
        next(
          new AppError(
            429,
            "RATE_LIMITED",
            "Too many requests; retry after the rate limit window",
          ),
        );
        return;
      }
      next();
    } catch {
      next(
        new AppError(
          503,
          "RATE_LIMIT_STORE_UNAVAILABLE",
          "Request rate limit could not be checked",
        ),
      );
    }
  };
}
