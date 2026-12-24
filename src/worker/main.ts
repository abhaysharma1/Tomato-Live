import { Worker } from "bullmq";
import type { ConnectionOptions } from "bullmq";
import { loadEnvironment } from "../config/env.js";
import {
  createRuntimeClients,
  connectRuntimeClients,
} from "../infra/clients.js";
import { createLogger } from "../infra/logger.js";
import { OutboxPublisher, reconcileDurableWork } from "../infra/outbox.js";
import { createQueues, queueNames } from "../infra/queues.js";
import type { DispatchJob } from "../infra/queues.js";
import { DispatchService } from "../features/dispatch/service.js";
import { OfferExpiryService } from "../features/dispatch/expiry-service.js";
import type { OfferExpiryJob } from "../infra/queues.js";

async function main(): Promise<void> {
  const env = loadEnvironment();
  const logger = createLogger(env);
  const clients = createRuntimeClients(env, logger);

  try {
    await connectRuntimeClients(clients);
  } catch (error) {
    logger.fatal({ err: error }, "worker dependency startup failed");
    await clients.close().catch((closeError: unknown) => {
      logger.error(
        { err: closeError },
        "failed to close dependencies after startup error",
      );
    });
    process.exitCode = 1;
    return;
  }

  const queues = createQueues(clients.queueRedis, logger);
  const publisher = new OutboxPublisher(
    clients.pool,
    queues,
    logger,
    clients.locationRedis,
  );
  const dispatchService = new DispatchService(
    clients.pool,
    clients.locationRedis,
    queues.dispatch,
    logger,
    env.DISPATCH_RIDER_COOLDOWN_SECONDS,
  );
  const dispatchWorker = new Worker<DispatchJob, unknown, string>(
    queueNames.dispatch,
    async (job) => dispatchService.dispatch(job.data),
    {
      connection: clients.queueRedis as unknown as ConnectionOptions,
      concurrency: env.DISPATCH_WORKER_CONCURRENCY,
      
    },
  );
  dispatchWorker.on("failed", (job, error) => {
    logger.error(
      {
        job_id: job?.id,
        order_id: job?.data.order_id,
        retry: job?.attemptsMade,
        outcome: "dispatch_job_failed",
        error_code:
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          typeof error.code === "string"
            ? error.code
            : "DISPATCH_FAILED",
      },
      "dispatch job failed",
    );
  });
  dispatchWorker.on("error", (error) => {
    logger.error(
      {
        outcome: "dispatch_worker_error",
        error_code: getErrorCode(error),
      },
      "dispatch worker error",
    );
  });
  const expiryService = new OfferExpiryService(
    clients.pool,
    queues.offerExpiry,
    logger,
  );
  const expiryWorker = new Worker<OfferExpiryJob, unknown, string>(
    queueNames.offerExpiry,
    async (job) => expiryService.expire(job.data),
    {
      connection: clients.queueRedis as unknown as ConnectionOptions,
      concurrency: env.OFFER_EXPIRY_WORKER_CONCURRENCY,
    },
  );

  expiryWorker.on("error", (error) => {
    logger.error(
      {
        outcome: "offer_expiry_worker_error",
        error_code: getErrorCode(error),
      },
      "offer expiry worker error",
    );
  });
  let publishing = false;
  let reconciling = false;
  const publish = async (): Promise<void> => {
    if (publishing) return;
    publishing = true;
    try {
      await publisher.publishBatch();
    } catch (error) {
      logger.error(
        {
          err: error,
          outcome: "poll_failed",
          error_code: "OUTBOX_POLL_FAILED",
        },
        "outbox polling failed",
      );
    } finally {
      publishing = false;
    }
  };
  const reconcile = async (): Promise<void> => {
    if (reconciling) return;
    reconciling = true;
    try {
      await reconcileDurableWork(clients.pool, queues, logger);
    } catch (error) {
      logger.error(
        {
          err: error,
          outcome: "reconcile_failed",
          error_code: "RECONCILE_FAILED",
        },
        "durable work reconciliation failed",
      );
    } finally {
      reconciling = false;
    }
  };

  await publish();
  await reconcile();
  const outboxTimer = setInterval(() => void publish(), 1_000);
  const reconcileTimer = setInterval(() => void reconcile(), 30_000);
  logger.info({ outcome: "started" }, "outbox and BullMQ worker started");

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(outboxTimer);
    clearInterval(reconcileTimer);
    logger.info(
      { signal, outcome: "shutdown_started" },
      "worker shutdown requested",
    );
    void (async (): Promise<void> => {
      await expiryWorker.close();
      await dispatchWorker.close();
      await queues.close();
      await clients.close();
    })()
      .then(() =>
        logger.info(
          { outcome: "shutdown_complete" },
          "worker shutdown complete",
        ),
      )
      .catch((error: unknown) => {
        logger.error(
          { err: error, outcome: "shutdown_failed" },
          "worker shutdown failed",
        );
        process.exitCode = 1;
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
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
  return "WORKER_ERROR";
}

main().catch((error: unknown) => {
  console.error("Worker startup failed", error);
  process.exitCode = 1;
});
