import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import type { Pool } from "pg";

const ADVISORY_LOCK_KEY = "8390044896147237993";
const MIGRATION_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const DEFAULT_MIGRATIONS_DIRECTORY = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export class MigrationChecksumError extends Error {
  constructor(name: string) {
    super(`Applied migration checksum does not match file: ${name}`);
    this.name = "MigrationChecksumError";
  }
}

async function readMigrations(directory: string): Promise<Migration[]> {
  const files = (await readdir(directory))
    .filter((file) => file.endsWith(".sql"))
    .sort((left, right) => left.localeCompare(right));

  const invalid = files.filter((file) => !MIGRATION_NAME.test(file));
  if (invalid.length > 0) {
    throw new Error(`Invalid migration file name(s): ${invalid.join(", ")}`);
  }

  const migrations = await Promise.all(
    files.map(async (name): Promise<Migration> => {
      const sql = await readFile(join(directory, name), "utf8");
      if (sql.trim().length === 0) {
        throw new Error(`Migration file is empty: ${name}`);
      }
      return {
        name,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
      };
    }),
  );

  for (let index = 1; index < migrations.length; index += 1) {
    if (
      migrations[index - 1]?.name.slice(0, 4) ===
      migrations[index]?.name.slice(0, 4)
    ) {
      throw new Error(
        `Duplicate migration version: ${migrations[index]?.name.slice(0, 4)}`,
      );
    }
  }

  return migrations;
}

export async function runMigrations(
  pool: Pool,
  options: { directory?: string; logger?: Logger } = {},
): Promise<MigrationResult> {
  const directory = options.directory ?? DEFAULT_MIGRATIONS_DIRECTORY;
  const migrations = await readMigrations(directory);
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];
  let lockAcquired = false;

  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [
      ADVISORY_LOCK_KEY,
    ]);
    lockAcquired = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        checksum char(64) NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )
    `);

    const existingResult = await client.query<{
      version: string;
      checksum: string;
    }>("SELECT version, checksum FROM schema_migrations ORDER BY version");
    const existing = new Map(
      existingResult.rows.map((row) => [row.version, row.checksum.trim()]),
    );
    const knownMigrationNames = new Set(
      migrations.map((migration) => migration.name),
    );

    for (const [version] of existing) {
      if (!knownMigrationNames.has(version)) {
        throw new Error(
          `Database contains migration ${version} but the migration file is missing`,
        );
      }
    }

    for (const migration of migrations) {
      const previousChecksum = existing.get(migration.name);
      if (previousChecksum !== undefined) {
        if (previousChecksum !== migration.checksum) {
          throw new MigrationChecksumError(migration.name);
        }
        skipped.push(migration.name);
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)",
          [migration.name, migration.checksum],
        );
        await client.query("COMMIT");
        applied.push(migration.name);
        options.logger?.info(
          {
            migration: migration.name,
            checksum: migration.checksum,
            outcome: "applied",
          },
          "database migration applied",
        );
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }

    return { applied, skipped };
  } finally {
    if (lockAcquired) {
      await client
        .query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY])
        .catch((error: unknown) => {
          options.logger?.error(
            { err: error, outcome: "unlock_failed" },
            "database migration advisory lock release failed",
          );
        });
    }
    client.release();
  }
}
