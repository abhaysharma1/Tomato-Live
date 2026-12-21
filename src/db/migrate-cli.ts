import { loadEnvironment } from "../config/env.js";
import { createLogger } from "../infra/logger.js";
import { runMigrations } from "./migrate.js";
import { Pool } from "pg";

async function main(): Promise<void> {
  const env = loadEnvironment();
  const logger = createLogger(env);
  const pool = new Pool({ connectionString: env.DATABASE_URL });

  try {
    const result = await runMigrations(pool, { logger });
    logger.info(
      {
        applied_count: result.applied.length,
        skipped_count: result.skipped.length,
        outcome: "complete",
      },
      "database migrations complete",
    );
  } catch (error) {
    logger.fatal(
      { err: error, outcome: "failed" },
      "database migrations failed",
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error("Migration process failed", error);
  process.exitCode = 1;
});
