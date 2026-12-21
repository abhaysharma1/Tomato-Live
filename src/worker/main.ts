import { loadEnvironment } from "../config/env.js";
import {
  createRuntimeClients,
  connectRuntimeClients,
} from "../infra/clients.js";
import { createLogger } from "../infra/logger.js";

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

  logger.info(
    { outcome: "started" },
    "worker foundation started; no queues registered in Phase 01",
  );
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, outcome: "shutdown_started" },
      "worker shutdown requested",
    );
    void clients
      .close()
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

main().catch((error: unknown) => {
  console.error("Worker startup failed", error);
  process.exitCode = 1;
});
