import type { Pool } from "pg";

export type CheckOutcome = "PASS" | "FAIL" | "BLOCKED" | "NOT_APPLICABLE";

export interface AuditCheck {
  case_id: string;
  observed_count: number | null;
  expected_count: number | null;
  outcome: CheckOutcome;
  reason: string;
  sample_ids: string[];
}

export interface AuditScope {
  orderIds: string[];
  riderIds: string[];
}

interface CountRow {
  count: string;
  sample_ids: string[] | null;
}

export async function auditRun(
  pool: Pool,
  scope: AuditScope,
): Promise<AuditCheck[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const identity = await client.query<{
      database_name: string;
      read_only: string;
      can_write: boolean;
    }>(
      `SELECT current_database() AS database_name,
              current_setting('transaction_read_only') AS read_only,
              EXISTS (
                SELECT 1
                  FROM unnest(ARRAY[
                    'users', 'restaurants', 'riders', 'orders',
                    'order_status_history', 'idempotency_keys', 'payments',
                    'payment_events', 'dispatch_offers', 'outbox_events',
                    'dispatch_attempts'
                  ]) AS tables(table_name)
                 WHERE has_table_privilege(current_user, table_name, 'INSERT')
                    OR has_table_privilege(current_user, table_name, 'UPDATE')
                    OR has_table_privilege(current_user, table_name, 'DELETE')
              ) AS can_write`,
    );
    const databaseName = identity.rows[0]?.database_name ?? "";
    if (!databaseName.startsWith("tomato_test_")) {
      throw new Error("Audit refused: database name is not a tomato_test_* DB");
    }
    if (identity.rows[0]?.read_only !== "on") {
      throw new Error("Audit refused: transaction is not read only");
    }
    if (identity.rows[0]?.can_write) {
      throw new Error("Audit refused: audit DB role has write privileges");
    }

    const checks: AuditCheck[] = [];
    const missing = await client.query<CountRow>(
      `SELECT count(*) FILTER (WHERE orders.id IS NULL)::text AS count,
              coalesce(array_agg(expected.id) FILTER (WHERE orders.id IS NULL), '{}') AS sample_ids
         FROM unnest($1::uuid[]) AS expected(id)
         LEFT JOIN orders ON orders.id = expected.id`,
      [scope.orderIds],
    );
    checks.push(
      countCheck(
        "DB01",
        missing.rows[0],
        0,
        "All API-acknowledged run-scoped orders exist",
      ),
    );

    const duplicateAssignments = await client.query<CountRow>(
      `SELECT count(*)::text AS count,
              coalesce(array_agg(duplicates.order_id), '{}') AS sample_ids
         FROM (
           SELECT order_id
             FROM dispatch_offers
            WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
            GROUP BY order_id
           HAVING count(*) > 1
           LIMIT 20
         ) AS duplicates`,
      [scope.orderIds],
    );
    checks.push(
      countCheck(
        "DB02",
        duplicateAssignments.rows[0],
        0,
        "No run order has multiple accepted offers",
      ),
    );

    const riderCapacity = await client.query<CountRow>(
      `SELECT count(*)::text AS count,
              coalesce(array_agg(id), '{}') AS sample_ids
         FROM riders
        WHERE id = ANY($1::uuid[])
          AND (reserved_slots < 0 OR active_orders < 0
               OR reserved_slots + active_orders > capacity
               OR reserved_slots <> (
                 SELECT count(*) FROM dispatch_offers offers
                  WHERE offers.rider_id = riders.id AND offers.status = 'PENDING'
               )
               OR active_orders <> (
                 SELECT count(*) FROM orders
                  WHERE orders.rider_id = riders.id
                    AND orders.status IN ('READY', 'PICKED_UP')
               ))`,
      [scope.riderIds],
    );
    checks.push(
      countCheck(
        "DB03",
        riderCapacity.rows[0],
        0,
        "Run rider capacity counters match pending offers and active orders",
      ),
    );

    const orderOfferConsistency = await client.query<CountRow>(
      `SELECT count(*)::text AS count,
              coalesce(array_agg(orders.id), '{}') AS sample_ids
         FROM orders
        WHERE orders.id = ANY($1::uuid[])
          AND (
            (orders.rider_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM dispatch_offers offers
               WHERE offers.order_id = orders.id
                 AND offers.rider_id = orders.rider_id
                 AND offers.status = 'ACCEPTED'
            ))
            OR
            (orders.status IN ('READY', 'PICKED_UP')
             AND orders.rider_id IS NOT NULL
             AND orders.dispatch_status <> 'ASSIGNED')
          )`,
      [scope.orderIds],
    );
    checks.push(
      countCheck(
        "DB04",
        orderOfferConsistency.rows[0],
        0,
        "Assigned orders agree with their accepted offer and dispatch state",
      ),
    );

    const paymentConsistency = await client.query<CountRow>(
      `SELECT count(*)::text AS count,
              coalesce(array_agg(orders.id), '{}') AS sample_ids
         FROM orders
         LEFT JOIN payments ON payments.order_id = orders.id
        WHERE orders.id = ANY($1::uuid[])
          AND (
            payments.id IS NULL
            OR payments.amount_minor <> orders.total_minor
            OR payments.status <> orders.payment_status
          )`,
      [scope.orderIds],
    );
    checks.push(
      countCheck(
        "DB05",
        paymentConsistency.rows[0],
        0,
        "Payment row exists and amount/status match each run order",
      ),
    );
    await client.query("COMMIT");
    return checks;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function countCheck(
  caseId: string,
  row: CountRow | undefined,
  expectedCount: number,
  reason: string,
): AuditCheck {
  const observedCount = Number(row?.count ?? Number.NaN);
  if (!Number.isSafeInteger(observedCount)) {
    return {
      case_id: caseId,
      observed_count: null,
      expected_count: expectedCount,
      outcome: "BLOCKED",
      reason: "Query did not return a valid count",
      sample_ids: [],
    };
  }
  return {
    case_id: caseId,
    observed_count: observedCount,
    expected_count: expectedCount,
    outcome: observedCount === expectedCount ? "PASS" : "FAIL",
    reason,
    sample_ids: (row?.sample_ids ?? []).slice(0, 20),
  };
}
