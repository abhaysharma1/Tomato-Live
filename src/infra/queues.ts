import { Queue, QueueEvents } from "bullmq";
import type { ConnectionOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";

export const queueNames = {
  dispatch: "dispatch",
  offerExpiry: "offer-expiry",
  maintenance: "maintenance",
} as const;

export interface DispatchJob {
  order_id: string;
  event_id: string;
  reason: "ORDER_READY" | "RECONCILIATION" | "RETRY";
  attempt: number;
}

export interface OfferExpiryJob {
  offer_id: string;
  order_id: string;
  event_id?: string;
  expires_at: string;
  retry_count?: number;
}

export interface TrackingNotificationJob {
  event_id: string;
  event_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
}

export interface QueueSet {
  dispatch: Queue<DispatchJob, unknown, string, DispatchJob, unknown, string>;
  offerExpiry: Queue<
    OfferExpiryJob,
    unknown,
    string,
    OfferExpiryJob,
    unknown,
    string
  >;
  maintenance: Queue<
    TrackingNotificationJob,
    unknown,
    string,
    TrackingNotificationJob,
    unknown,
    string
  >;
  events: QueueEvents[];
  close: () => Promise<void>;
}

export function createQueues(connection: Redis, logger: Logger): QueueSet {
  const defaults = {
    attempts: 5,
    backoff: { type: "exponential" as const, delay: 1_000 },
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 100_000 },
    removeOnFail: false,
  };
  const dispatch = new Queue<DispatchJob>(queueNames.dispatch, {
    connection: connection as unknown as ConnectionOptions,
    defaultJobOptions: defaults,
  });
  const offerExpiry = new Queue<OfferExpiryJob>(queueNames.offerExpiry, {
    connection: connection as unknown as ConnectionOptions,
    defaultJobOptions: defaults,
  });
  const maintenance = new Queue<TrackingNotificationJob>(
    queueNames.maintenance,
    {
      connection: connection as unknown as ConnectionOptions,
      defaultJobOptions: defaults,
    },
  );
  const events = [dispatch, offerExpiry, maintenance].map(
    (queue) =>
      new QueueEvents(queue.name, {
        connection: connection as unknown as ConnectionOptions,
      }),
  );
  for (const queueEvents of events) {
    queueEvents.on("failed", ({ jobId }) => {
      logger.error(
        {
          queue: queueEvents.name,
          job_id: jobId,
          outcome: "failed",
          error_code: "JOB_FAILED",
        },
        "BullMQ job failed",
      );
    });
  }
  return {
    dispatch,
    offerExpiry,
    maintenance,
    events,
    close: async (): Promise<void> => {
      await Promise.all([
        dispatch.close(),
        offerExpiry.close(),
        maintenance.close(),
        ...events.map((event) => event.close()),
      ]);
    },
  };
}
