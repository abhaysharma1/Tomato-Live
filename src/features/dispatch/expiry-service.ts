import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Queue } from "bullmq";
import type { Pool } from "pg";
import type { Logger } from "pino";
import { AppError } from "../../shared/http/errors.js";
import type { OfferExpiryJob } from "../../infra/queues.js";
import {
  expirePendingOffer,
  findOfferOrderId,
  insertDispatchLifecycleOutbox,
  isOfferExpired,
  lockDispatchOffer,
  lockDispatchOrder,
  lockDispatchRider,
  releaseDispatchReservation,
  setReadyOrderWaiting,
} from "./repository.js";

interface ExpireResult {
  outcome: "expired" | "already_resolved" | "rescheduled";
  expires_at?: Date;
}

const maxTransactionAttempts = 3;
const transientPostgresCodes = new Set(["40001", "40P01"]);

export class OfferExpiryService {
  constructor(
    private readonly pool: Pool,
    private readonly expiryQueue: Queue<
      OfferExpiryJob,
      unknown,
      string,
      OfferExpiryJob,
      unknown,
      string
    >,
    private readonly logger: Logger,
  ) {}

  async expire(job: OfferExpiryJob): Promise<ExpireResult> {
    const startedAt = performance.now();
    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const orderId =
          (await findOfferOrderId(client, job.offer_id)) ?? job.order_id;
        if (orderId !== job.order_id) {
          throw new AppError(
            409,
            "OFFER_ORDER_MISMATCH",
            "Offer does not belong to the queued order",
          );
        }
        const order = await lockDispatchOrder(client, orderId);
        if (!order) {
          await client.query("COMMIT");
          inTransaction = false;
          return { outcome: "already_resolved" };
        }
        const offer = await lockDispatchOffer(client, job.offer_id, orderId);
        if (!offer || offer.status !== "PENDING") {
          await client.query("COMMIT");
          inTransaction = false;
          this.log(job, "already_resolved", startedAt);
          return { outcome: "already_resolved" };
        }
        if (!(await lockDispatchRider(client, offer.rider_id))) {
          throw new AppError(
            409,
            "RIDER_NOT_FOUND",
            "Offer rider was not found",
          );
        }
        if (!(await isOfferExpired(client, offer.id))) {
          await client.query("COMMIT");
          inTransaction = false;
          const result = {
            outcome: "rescheduled" as const,
            expires_at: offer.expires_at,
          };
          await this.scheduleAgain(job, offer.expires_at);
          this.log(job, "rescheduled", startedAt);
          return result;
        }
        if (!(await releaseDispatchReservation(client, offer.rider_id))) {
          throw new AppError(
            409,
            "OFFER_RESERVATION_MISSING",
            "Offer capacity reservation is no longer available",
          );
        }
        await expirePendingOffer(client, offer.id);
        if (order.status === "READY" && order.rider_id === null) {
          await setReadyOrderWaiting(client, order.id);
          await insertDispatchLifecycleOutbox(client, {
            eventId: randomUUID(),
            orderId: order.id,
            eventType: "OFFER_EXPIRED",
            payload: {
              order_id: order.id,
              offer_id: offer.id,
            },
          });
        }
        await client.query("COMMIT");
        inTransaction = false;
        this.log(job, "expired", startedAt, offer.rider_id);
        return { outcome: "expired" };
      } catch (error) {
        if (inTransaction)
          await client.query("ROLLBACK").catch(() => undefined);
        if (
          isTransientPostgresError(error) &&
          attempt + 1 < maxTransactionAttempts
        ) {
          continue;
        }
        this.logger.error(
          {
            job_id: job.event_id,
            order_id: job.order_id,
            offer_id: job.offer_id,
            outcome: "expiry_failed",
            error_code: getErrorCode(error),
            elapsed_ms: Math.round(performance.now() - startedAt),
          },
          "offer expiry failed",
        );
        throw error;
      } finally {
        client.release();
      }
    }
    throw new AppError(
      503,
      "TRANSACTION_RETRY_EXHAUSTED",
      "Offer expiry could not be completed",
    );
  }

  private async scheduleAgain(
    job: OfferExpiryJob,
    expiresAt: Date,
  ): Promise<void> {
    const retryCount = (job.retry_count ?? 0) + 1;
    await this.expiryQueue.add(
      "expire-offer",
      {
        ...job,
        event_id: randomUUID(),
        retry_count: retryCount,
        expires_at: expiresAt.toISOString(),
      },
      {
        jobId: `offer-expiry-retry-${job.offer_id}-${retryCount}`,
        delay: Math.max(1, expiresAt.getTime() - Date.now()),
      },
    );
  }

  private log(
    job: OfferExpiryJob,
    outcome: string,
    startedAt: number,
    riderId?: string,
  ): void {
    this.logger.info(
      {
        job_id: job.event_id,
        order_id: job.order_id,
        offer_id: job.offer_id,
        ...(riderId ? { rider_id: riderId } : {}),
        outcome,
        elapsed_ms: Math.round(performance.now() - startedAt),
      },
      "offer expiry job completed",
    );
  }
}

function getErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  if (error instanceof AppError) return error.code;
  return "OFFER_EXPIRY_FAILED";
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
