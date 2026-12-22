import { Router } from "express";
import type { Pool } from "pg";
import type { Environment } from "../../config/env.js";
import { AppError } from "../../shared/http/errors.js";
import { requireAuth, requireRole } from "../auth/middleware.js";
import type { AuthenticatedRequest } from "../auth/types.js";
import type { Logger } from "pino";
import { listPendingOffers } from "./repository.js";
import { OfferService } from "./offer-service.js";

export function dispatchRoutes(
  pool: Pool,
  env: Environment,
  logger: Logger,
): Router {
  const router = Router();
  const offerService = new OfferService(pool, logger);

  router.get(
    "/:riderId/offers",
    requireAuth(env),
    requireRole("RIDER"),
    async (request, response) => {
      const riderId = parseRiderId(request.params["riderId"]);
      const actor = (request as AuthenticatedRequest).auth;
      if (!actor) {
        throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
      }
      if (actor.rider_id?.toLowerCase() !== riderId.toLowerCase()) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Rider offers access is not permitted",
        );
      }
      const offers = await listPendingOffers(pool, riderId);
      response.status(200).json({ offers });
    },
  );
  router.post(
    "/:riderId/offers/:offerId/accept",
    requireAuth(env),
    requireRole("RIDER"),
    async (request, response) => {
      const riderId = parseRiderId(request.params["riderId"]);
      const offerId = parseUuid(request.params["offerId"], "offer");
      const actor = (request as AuthenticatedRequest).auth;
      if (!actor) {
        throw new AppError(401, "UNAUTHORIZED", "Authentication is required");
      }
      if (actor.rider_id?.toLowerCase() !== riderId.toLowerCase()) {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Rider offers access is not permitted",
        );
      }
      const result = await offerService.acceptOffer(
        riderId,
        offerId,
        String(request.id),
      );
      response.status(200).json(result);
    },
  );
  return router;
}

function parseRiderId(value: string | string[] | undefined): string {
  const id = typeof value === "string" ? value : undefined;
  if (
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    throw new AppError(400, "INVALID_RIDER_ID", "Rider ID must be a UUID");
  }
  return id;
}

function parseUuid(
  value: string | string[] | undefined,
  field: string,
): string {
  const id = typeof value === "string" ? value : undefined;
  if (
    !id ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    throw new AppError(
      400,
      `INVALID_${field.toUpperCase()}_ID`,
      `${field} ID must be a UUID`,
    );
  }
  return id;
}
