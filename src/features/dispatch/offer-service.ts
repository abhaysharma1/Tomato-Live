import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import type { Logger } from "pino";
import { randomUUID } from "node:crypto";
import { AppError } from "../../shared/http/errors.js";
import {
  acceptPendingOffer,
  assignOrderToRider,
  convertReservationToActive,
  findOfferOrderId,
  insertDispatchLifecycleOutbox,
  isOfferExpired,
  lockDispatchOffer,
  lockDispatchOrder,
  lockDispatchRider,
} from "./repository.js";

const maxTransactionAttempts = 3;
const transientPostgresCodes = new Set(["40001", "40P01"]);

export interface AcceptedOffer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  dispatch_status: "ASSIGNED";
}

export class OfferService {
  constructor(
    private readonly pool: Pool,
    private readonly logger: Logger,
  ) {}

  async acceptOffer(
    riderId: string,
    offerId: string,
    requestId?: string,
  ): Promise<AcceptedOffer> {
    const startedAt = performance.now();
    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      let orderIdForLog: string | undefined;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const orderId = await findOfferOrderId(client, offerId);
        if (!orderId) {
          throw new AppError(404, "OFFER_NOT_FOUND", "Offer was not found");
        }
        orderIdForLog = orderId;
        const order = await lockDispatchOrder(client, orderId);
        if (!order) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order was not found");
        }
        const offer = await lockDispatchOffer(client, offerId, orderId);
        if (!offer) {
          throw new AppError(404, "OFFER_NOT_FOUND", "Offer was not found");
        }
        if (offer.rider_id !== riderId) {
          throw new AppError(
            403,
            "FORBIDDEN",
            "Offer does not belong to this rider",
          );
        }

        if (offer.status === "ACCEPTED" && order.rider_id === riderId) {
          await client.query("COMMIT");
          inTransaction = false;
          this.log(
            riderId,
            orderId,
            offerId,
            "duplicate_accept",
            startedAt,
            undefined,
            requestId,
          );
          return {
            offer_id: offerId,
            order_id: orderId,
            rider_id: riderId,
            dispatch_status: "ASSIGNED",
          };
        }
        if (offer.status !== "PENDING") {
          throw new AppError(
            409,
            "OFFER_NOT_PENDING",
            "Offer is no longer pending",
          );
        }
        if (!(await lockDispatchRider(client, riderId))) {
          throw new AppError(404, "RIDER_NOT_FOUND", "Rider was not found");
        }
        if (await isOfferExpired(client, offerId)) {
          throw new AppError(409, "OFFER_EXPIRED", "Offer has expired");
        }
        if (order.status !== "READY" || order.rider_id !== null) {
          throw new AppError(
            409,
            "ORDER_NOT_ASSIGNABLE",
            "Order is no longer ready for assignment",
          );
        }
        if (!(await convertReservationToActive(client, riderId))) {
          throw new AppError(
            409,
            "OFFER_RESERVATION_MISSING",
            "Offer capacity reservation is no longer available",
          );
        }
        await acceptPendingOffer(client, offerId);
        await assignOrderToRider(client, orderId, riderId);
        await insertDispatchLifecycleOutbox(client, {
          eventId: randomUUID(),
          orderId,
          eventType: "ORDER_ASSIGNED",
          payload: {
            order_id: orderId,
            rider_id: riderId,
            offer_id: offerId,
          },
        });
        await client.query("COMMIT");
        inTransaction = false;
        this.log(
          riderId,
          orderId,
          offerId,
          "accepted",
          startedAt,
          undefined,
          requestId,
        );
        return {
          offer_id: offerId,
          order_id: orderId,
          rider_id: riderId,
          dispatch_status: "ASSIGNED",
        };
      } catch (error) {
        if (inTransaction)
          await client.query("ROLLBACK").catch(() => undefined);
        if (
          isTransientPostgresError(error) &&
          attempt + 1 < maxTransactionAttempts
        ) {
          continue;
        }
        this.log(
          riderId,
          orderIdForLog,
          offerId,
          "accept_failed",
          startedAt,
          error,
          requestId,
        );
        throw error;
      } finally {
        client.release();
      }
    }
    throw new AppError(
      503,
      "TRANSACTION_RETRY_EXHAUSTED",
      "Offer acceptance could not be completed",
    );
  }

  private log(
    riderId: string,
    orderId: string | undefined,
    offerId: string,
    outcome: string,
    startedAt: number,
    error?: unknown,
    requestId?: string,
  ): void {
    const context = {
      ...(requestId ? { request_id: requestId } : {}),
      rider_id: riderId,
      ...(orderId ? { order_id: orderId } : {}),
      offer_id: offerId,
      outcome,
      elapsed_ms: Math.round(performance.now() - startedAt),
      ...(error ? { error_code: getErrorCode(error) } : {}),
    };
    if (error) {
      this.logger.warn(context, "offer acceptance failed");
    } else {
      this.logger.info(context, "offer acceptance completed");
    }
  }
}

function getErrorCode(error: unknown): string {
  if (
    error instanceof AppError ||
    (typeof error === "object" && error !== null && "code" in error)
  ) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
    ) {
      return error.code;
    }
    if (error instanceof AppError) return error.code;
  }
  return "OFFER_ACCEPT_FAILED";
}

function isTransientPostgresError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    transientPostgresCodes.has(error.code)
  );
}
