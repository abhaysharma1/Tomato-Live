import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import type { Logger } from "pino";
import type { Redis } from "ioredis";
import type { Queue } from "bullmq";
import type { DispatchJob } from "../../infra/queues.js";
import { findNearestFreshRiders, isRiderFresh } from "../locations/service.js";
import {
  findDispatchOrder,
  hasPendingOffer,
  insertDispatchOffer,
  insertOfferCreatedOutbox,
  isRiderInCooldown,
  listPendingOffers,
  lockDispatchOrder,
  markOrderOffered,
  nextAttemptNumber,
  recordDispatchAttempt,
  reserveRiderCapacity,
  riderExists,
} from "./repository.js";

const searchRadiiKm = [2, 5, 10] as const;
const maxTransactionAttempts = 3;
const transientPostgresCodes = new Set(["40001", "40P01"]);

interface DispatchResult {
  outcome:
    | "offer_created"
    | "pending_offer_exists"
    | "order_not_dispatchable"
    | "retry_scheduled";
  offer_id?: string;
  rider_id?: string;
}

export class DispatchService {
  constructor(
    private readonly pool: Pool,
    private readonly locationRedis: Redis,
    private readonly dispatchQueue: Queue<
      DispatchJob,
      unknown,
      string,
      DispatchJob,
      unknown,
      string
    >,
    private readonly logger: Logger,
    private readonly riderCooldownSeconds: number,
  ) {}

  async dispatch(job: DispatchJob): Promise<DispatchResult> {
    const startedAt = performance.now();
    const order = await findDispatchOrder(this.pool, job.order_id);
    if (!order || order.status !== "READY" || order.rider_id !== null) {
      this.logOutcome(job, "order_not_dispatchable", startedAt);
      return { outcome: "order_not_dispatchable" };
    }

    let anyCandidateFound = false;
    const examinedRiders = new Set<string>();
    for (const radiusKm of searchRadiiKm) {
      const candidates = await findNearestFreshRiders(this.locationRedis, {
        lat: order.restaurant_latitude,
        lng: order.restaurant_longitude,
        radiusKm,
        limit: 5000,
      });
      if (candidates.length > 0) anyCandidateFound = true;
      for (const candidate of candidates) {
        if (examinedRiders.has(candidate.rider_id)) continue;
        examinedRiders.add(candidate.rider_id);
        if (!(await isRiderFresh(this.locationRedis, candidate.rider_id))) {
          continue;
        }
        const result = await this.tryCandidate(
          job.order_id,
          candidate.rider_id,
          radiusKm,
        );
        if (result.outcome !== "candidate_rejected") {
          this.logOutcome(job, result.outcome, startedAt, {
            rider_id: candidate.rider_id,
            ...("offer_id" in result ? { offer_id: result.offer_id } : {}),
          });
          if (result.outcome === "offer_created" && "offer_id" in result) {
            return {
              outcome: "offer_created",
              offer_id: result.offer_id,
              rider_id: candidate.rider_id,
            };
          }
          return result;
        }
      }
    }

    if (!anyCandidateFound) {
      await this.recordNoFreshCandidate(job.order_id);
    }
    const currentAttempt = Number.isSafeInteger(job.attempt)
      ? Math.max(0, job.attempt)
      : 0;
    const retryAttempt = currentAttempt + 1;
    const delay = Math.min(10_000, 5_000 + currentAttempt * 1_000);
    await this.dispatchQueue.add(
      "dispatch-order",
      {
        order_id: job.order_id,
        event_id: randomUUID(),
        reason: "RETRY",
        attempt: retryAttempt,
      },
      {
        jobId: `dispatch-retry-${job.order_id}-${retryAttempt}`,
        delay,
      },
    );
    this.logOutcome(job, "retry_scheduled", startedAt, {
      retry: retryAttempt,
      retry_delay_ms: delay,
      reason_code: anyCandidateFound ? "NO_ELIGIBLE_RIDER" : "NO_FRESH_RIDER",
    });
    return { outcome: "retry_scheduled" };
  }

  async getRiderOffers(
    riderId: string,
  ): Promise<Array<{ offer_id: string; order_id: string }>> {
    return listPendingOffers(this.pool, riderId);
  }

  private async tryCandidate(
    orderId: string,
    riderId: string,
    radiusKm: number,
  ): Promise<
    | { outcome: "candidate_rejected" }
    | { outcome: "offer_created"; offer_id: string }
    | { outcome: "pending_offer_exists" }
    | { outcome: "order_not_dispatchable" }
  > {
    for (let attempt = 0; attempt < maxTransactionAttempts; attempt += 1) {
      const client = await this.pool.connect();
      let inTransaction = false;
      try {
        await client.query("BEGIN");
        inTransaction = true;
        const order = await lockDispatchOrder(client, orderId);
        if (!order || order.status !== "READY" || order.rider_id !== null) {
          await client.query("COMMIT");
          inTransaction = false;
          return { outcome: "order_not_dispatchable" };
        }
        if (await hasPendingOffer(client, orderId)) {
          await client.query("COMMIT");
          inTransaction = false;
          return { outcome: "pending_offer_exists" };
        }

        const attemptNumber = await nextAttemptNumber(client, orderId);
        if (
          await isRiderInCooldown(
            client,
            orderId,
            riderId,
            this.riderCooldownSeconds,
          )
        ) {
          await recordDispatchAttempt(client, {
            orderId,
            attemptNumber,
            radiusKm,
            riderId,
            reasonCode: "RIDER_IN_COOLDOWN",
          });
          await client.query("COMMIT");
          inTransaction = false;
          return { outcome: "candidate_rejected" };
        }

        const reserved = await reserveRiderCapacity(client, riderId);
        if (!reserved) {
          const exists = await riderExists(client, riderId);
          await recordDispatchAttempt(client, {
            orderId,
            attemptNumber,
            radiusKm,
            riderId: exists ? riderId : null,
            reasonCode: exists ? "RIDER_AT_CAPACITY" : "RIDER_NOT_FOUND",
          });
          await client.query("COMMIT");
          inTransaction = false;
          return { outcome: "candidate_rejected" };
        }

        const offerId = randomUUID();
        const offer = await insertDispatchOffer(client, {
          offerId,
          orderId,
          riderId,
          attemptNumber,
        });
        await markOrderOffered(client, orderId);
        await recordDispatchAttempt(client, {
          orderId,
          attemptNumber,
          radiusKm,
          riderId,
          reasonCode: "OFFER_CREATED",
        });
        await insertOfferCreatedOutbox(client, {
          eventId: randomUUID(),
          orderId,
          offerId,
          expiresAt: offer.expires_at,
        });
        await client.query("COMMIT");
        inTransaction = false;
        return { outcome: "offer_created", offer_id: offerId };
      } catch (error) {
        if (inTransaction)
          await client.query("ROLLBACK").catch(() => undefined);
        if (
          isTransientPostgresError(error) &&
          attempt + 1 < maxTransactionAttempts
        ) {
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
    throw new Error("Dispatch transaction retry budget exhausted");
  }

  private async recordNoFreshCandidate(orderId: string): Promise<void> {
    const client = await this.pool.connect();
    let inTransaction = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;
      const order = await lockDispatchOrder(client, orderId);
      if (order?.status === "READY" && order.rider_id === null) {
        await recordDispatchAttempt(client, {
          orderId,
          attemptNumber: await nextAttemptNumber(client, orderId),
          radiusKm: searchRadiiKm.at(-1) ?? 10,
          riderId: null,
          reasonCode: "NO_FRESH_CANDIDATE",
        });
      }
      await client.query("COMMIT");
      inTransaction = false;
    } catch (error) {
      if (inTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private logOutcome(
    job: DispatchJob,
    outcome: string,
    startedAt: number,
    extra: Record<string, unknown> = {},
  ): void {
    this.logger.info(
      {
        job_id: job.event_id,
        order_id: job.order_id,
        outcome,
        elapsed_ms: Math.round(performance.now() - startedAt),
        ...extra,
      },
      "dispatch job completed",
    );
  }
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
