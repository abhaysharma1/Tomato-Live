import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { runMigrations } from "../../src/db/migrate.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

describe.skipIf(!testDatabaseUrl)("PostgreSQL migrations", () => {
  let adminPool: Pool;
  let migrationPool: Pool;
  let schemaName: string;

  beforeAll(async () => {
    if (!testDatabaseUrl) {
      throw new Error(
        "TEST_DATABASE_URL is required for migration integration tests",
      );
    }
    adminPool = new Pool({ connectionString: testDatabaseUrl });
    schemaName = `tomato_migration_test_${randomUUID().replaceAll("-", "")}`;
    await adminPool.query(`CREATE SCHEMA "${schemaName}"`);
    migrationPool = new Pool({
      connectionString: testDatabaseUrl,
      options: `-c search_path=${schemaName}`,
      max: 4,
    });
  });

  afterAll(async () => {
    await migrationPool?.end();
    if (schemaName) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    }
    await adminPool?.end();
  });

  it("applies once, safely reruns, and serializes concurrent runners", async () => {
    const concurrentResults = await Promise.all([
      runMigrations(migrationPool),
      runMigrations(migrationPool),
    ]);
    expect(
      concurrentResults.reduce((sum, result) => sum + result.applied.length, 0),
    ).toBe(2);
    expect(
      concurrentResults.reduce((sum, result) => sum + result.skipped.length, 0),
    ).toBe(2);

    const rerun = await runMigrations(migrationPool);
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toEqual([
      "0001_initial_schema.sql",
      "0002_dispatch_attempts.sql",
    ]);

    const tables = await migrationPool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()",
    );
    const names = new Set(tables.rows.map((row) => row.table_name));
    expect(names).toEqual(
      new Set([
        "schema_migrations",
        "users",
        "restaurants",
        "riders",
        "orders",
        "order_status_history",
        "idempotency_keys",
        "payments",
        "payment_events",
        "dispatch_offers",
        "dispatch_attempts",
        "outbox_events",
      ]),
    );
  });

  it("rejects capacity overflow and duplicate pending/accepted offers in PostgreSQL", async () => {
    const customerId = randomUUID();
    const restaurantUserId = randomUUID();
    const restaurantId = randomUUID();
    const riderUserId = randomUUID();
    const riderId = randomUUID();
    const orderId = randomUUID();
    const acceptedOrderId = randomUUID();
    await migrationPool.query(
      "INSERT INTO users (id, role, display_name) VALUES ($1, 'CUSTOMER', 'Test customer'), ($2, 'RESTAURANT', 'Test restaurant'), ($3, 'RIDER', 'Test rider')",
      [customerId, restaurantUserId, riderUserId],
    );
    await migrationPool.query(
      "INSERT INTO restaurants (id, user_id, name, latitude, longitude) VALUES ($1, $2, 'Test restaurant', 0, 0)",
      [restaurantId, restaurantUserId],
    );

    await expect(
      migrationPool.query(
        "INSERT INTO riders (id, user_id, capacity, reserved_slots, active_orders) VALUES ($1, $2, 1, 1, 1)",
        [randomUUID(), riderUserId],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await migrationPool.query(
      "INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, 2)",
      [riderId, riderUserId],
    );
    await migrationPool.query(
      "INSERT INTO orders (id, customer_id, restaurant_id, delivery_latitude, delivery_longitude, total_minor) VALUES ($1, $2, $3, 0, 0, 1200), ($4, $2, $3, 0, 0, 1200)",
      [orderId, customerId, restaurantId, acceptedOrderId],
    );
    await migrationPool.query(
      "INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt_number, expires_at) VALUES ($1, $2, $3, 'PENDING', 1, clock_timestamp() + interval '30 seconds')",
      [randomUUID(), orderId, riderId],
    );
    await expect(
      migrationPool.query(
        "INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt_number, expires_at) VALUES ($1, $2, $3, 'PENDING', 2, clock_timestamp() + interval '30 seconds')",
        [randomUUID(), orderId, riderId],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await migrationPool.query(
      "INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt_number, expires_at) VALUES ($1, $2, $3, 'ACCEPTED', 1, clock_timestamp() + interval '30 seconds')",
      [randomUUID(), acceptedOrderId, riderId],
    );
    await expect(
      migrationPool.query(
        "INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt_number, expires_at) VALUES ($1, $2, $3, 'ACCEPTED', 2, clock_timestamp() + interval '30 seconds')",
        [randomUUID(), acceptedOrderId, riderId],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });
});
