import { Router } from "express";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth } from "../auth/middleware.js";
import type { AuthenticatedRequest } from "../auth/types.js";
import { askSupportSchema } from "./schemas.js";
import { SupportService } from "./service.js";
import type { SupportProvider } from "./types.js";

export function supportRoutes(
  pool: Pool,
  redis: Redis,
  env: Environment,
  logger: Logger,
  provider?: SupportProvider,
): Router {
  const router = Router();
  const service = new SupportService(pool, redis, env, logger, provider);
  router.post("/ask", requireAuth(env), async (request, response) => {
    const parsed = askSupportSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(400, "INVALID_INPUT", "Support request is invalid");
    }
    const actor = (request as AuthenticatedRequest).auth;
    if (!actor) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
    }
    response
      .status(200)
      .json(await service.ask(parsed.data, actor, String(request.id)));
  });
  return router;
}
