import { Router } from "express";
import type { Pool } from "pg";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth, requireRole } from "../auth/middleware.js";
import type { AuthenticatedRequest } from "../auth/types.js";
import { createOrderSchema, updateOrderStatusSchema } from "./schemas.js";
import { OrdersService } from "./service.js";

export function orderRoutes(pool: Pool, env: Environment): Router {
  const router = Router();
  const service = new OrdersService(pool);

  router.post(
    "/",
    requireAuth(env),
    requireRole("CUSTOMER"),
    async (request, response) => {
      const parsed = createOrderSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "INVALID_INPUT", "Request body is invalid");
      }
      const key = request.header("idempotency-key");
      if (!key || key.length > 200) {
        throw new AppError(
          400,
          "IDEMPOTENCY_KEY_REQUIRED",
          "Idempotency-Key must contain 1 to 200 characters",
        );
      }
      const actor = (request as AuthenticatedRequest).auth;
      if (!actor) {
        throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
      }
      const result = await service.createOrder(actor, key, parsed.data);
      response.status(result.status).json(result.body);
    },
  );

  router.get("/:orderId", requireAuth(env), async (request, response) => {
    const orderId = parseOrderId(request.params["orderId"]);
    const actor = (request as AuthenticatedRequest).auth;
    if (!actor) {
      throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
    }
    response.json(await service.getOrder(orderId, actor));
  });

  router.post(
    "/:orderId/status",
    requireAuth(env),
    async (request, response) => {
      const orderId = parseOrderId(request.params["orderId"]);
      const parsed = updateOrderStatusSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "INVALID_INPUT", "Request body is invalid");
      }
      const actor = (request as AuthenticatedRequest).auth;
      if (!actor) {
        throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
      }
      response.json(
        await service.updateStatus(orderId, actor, parsed.data.status),
      );
    },
  );

  return router;
}

function parseOrderId(value: string | string[] | undefined): string {
  const parsed = typeof value === "string" ? value : undefined;
  if (
    !parsed ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      parsed,
    )
  ) {
    throw new AppError(400, "INVALID_ORDER_ID", "Order ID must be a UUID");
  }
  return parsed;
}
