import { Pool } from "pg";
import { Redis } from "ioredis";
import type { Environment } from "../config/env.js";
import type { Logger } from "pino";

export interface RuntimeClients {
  pool: Pool;
  locationRedis: Redis;
  queueRedis: Redis;
  close: () => Promise<void>;
}

export function createRuntimeClients(
  env: Environment,
  logger: Logger,
): RuntimeClients {
  const pool = new Pool({ connectionString: env.DATABASE_URL });
  const locationRedis = new Redis(env.REDIS_LOCATION_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  const queueRedis = new Redis(env.REDIS_QUEUE_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    enableOfflineQueue: false,
  });

  pool.on("error", (error) =>
    logger.error({ err: error }, "postgres pool error"),
  );
  locationRedis.on("error", (error) =>
    logger.error({ err: error }, "location redis error"),
  );
  queueRedis.on("error", (error) =>
    logger.error({ err: error }, "queue redis error"),
  );

  return {
    pool,
    locationRedis,
    queueRedis,
    close: async (): Promise<void> => {
      const results = await Promise.allSettled([
        pool.end(),
        locationRedis.quit(),
        queueRedis.quit(),
      ]);
      const failures = results.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          "Failed to close one or more runtime clients",
        );
      }
    },
  };
}

export async function connectRuntimeClients(
  clients: RuntimeClients,
): Promise<void> {
  await Promise.all([
    clients.locationRedis.connect(),
    clients.queueRedis.connect(),
  ]);
}
