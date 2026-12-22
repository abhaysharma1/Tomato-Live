import { createServer } from "node:http";
import { loadEnvironment } from "../config/env.js";
import {
  createRuntimeClients,
  connectRuntimeClients,
} from "../infra/clients.js";
import { createLogger } from "../infra/logger.js";
import { createApp } from "./app.js";

async function main(): Promise<void> {
  const env = loadEnvironment();
  const logger = createLogger(env);
  const clients = createRuntimeClients(env, logger);
  let shuttingDown = false;

  try {
    await connectRuntimeClients(clients);
  } catch (error) {
    logger.fatal({ err: error }, "failed to connect runtime dependencies");
    await clients.close().catch((closeError: unknown) => {
      logger.error(
        { err: closeError },
        "failed to close dependencies after startup error",
      );
    });
    process.exitCode = 1;
    return;
  }

  const app = createApp({
    env,
    pool: clients.pool,
    locationRedis: clients.locationRedis,
    logger,
  });
  const server = createServer(app);
  server.listen(env.PORT, env.HOST, () => {
    logger.info(
      { host: env.HOST, port: env.PORT, outcome: "started" },
      "api server listening",
    );
  });

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, outcome: "shutdown_started" },
      "api shutdown requested",
    );
    server.close((serverError) => {
      const hub = app.locals["trackingHub"] as { close: () => Promise<void> };
      void Promise.all([clients.close(), hub.close()])
        .then(() => {
          if (serverError) throw serverError;
          logger.info(
            { outcome: "shutdown_complete" },
            "api shutdown complete",
          );
        })
        .catch((error: unknown) => {
          logger.error(
            { err: error, outcome: "shutdown_failed" },
            "api shutdown failed",
          );
          process.exitCode = 1;
        });
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("API startup failed", error);
  process.exitCode = 1;
});
