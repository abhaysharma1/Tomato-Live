# Tomato Live test suite

`API_COVERAGE.md` maps actual contracts and gaps. `PROGRESS.md` is the testing
suite's separate phase tracker; `docs/PROGRESS.md` remains the project tracker.
The harness does not change application behavior.

## Safety and current status

The intended payment interface is the signed `payment.succeeded` webhook and
the suite exercises it; external checkout/provider settlement is not part of
the implementation and is marked not applicable, not claimed as tested. The
backend also has no catalog/menu/address browsing or refund integration. SSE is
tested in the lifecycle but not driven as a streaming k6 scenario; those
limitations are reported separately.

The harness is fail-closed: it permits only loopback HTTP and a database named
`tomato_test_*`, requires an explicit disposable-local acknowledgement, and
does not permit stress/full-day profiles. Never put production URLs or real
secrets in this directory. Use `.env.example` as a template, not as credentials.

## Commands

Each run writes to `tests/reports/<run-id>/`. The unified runner requires a
disposable loopback target, a `tomato_test_*` database through a read-only audit
account, API readiness, and location/queue Redis. Load stage also requires k6.

```bash
corepack pnpm test:full -- --profile smoke
corepack pnpm test:full -- --profile normal --seed 42
corepack pnpm test:full -- --profile normal --stage load
corepack pnpm test:full -- --profile smoke --stage e2e
corepack pnpm test:full -- --profile smoke --stage concurrency
corepack pnpm test:full -- --profile smoke --stage load
corepack pnpm test:report -- --run <run-id>
```

`normal`/`peak` require `TEST_LOAD_AUTHORIZED=true`. They are capped at 2 and 5
order attempts/second, respectively. Actor provisioning remains capped by the
implemented hook at 100 riders, 50 restaurants, and 100 customers. Stress and
full-day are refused. Smoke runs at 1 attempt/second for 20 seconds, then riders
continue during the configured drain. These local workloads are not capacity
claims. Reports do not claim external provider checkout evidence.

Set variables from `.env.example` in the process; do not source the example
without changing credentials. The runner loads dotenv configuration; set
`DOTENV_CONFIG_PATH=tests/.env` if using a private file in this directory.
Concurrency additionally requires
`TEST_FIXTURE_DATABASE_URL`, a separate writable disposable test database. The
read-only audit URL must refer to the API's database for e2e/load reconciliation.
Enable `ENABLE_EVAL_ENDPOINTS=true` only on this isolated API. Start API and
worker separately and apply migrations first. The harness never starts,
reconfigures, or stops shared services.

On Windows, `tests/setup-local.ps1` creates fresh uniquely named disposable
PostgreSQL databases, applies the API database migrations, creates a
least-privilege read-only audit role, and writes generated local secrets to the
gitignored `tests/.env`. It does not delete existing databases or Redis data:

```powershell
.\tests\setup-local.ps1
$env:DOTENV_CONFIG_PATH = (Resolve-Path tests/.env).Path
corepack pnpm build
```

Then start API and worker in separate terminals with the same
`DOTENV_CONFIG_PATH`, and run:

```powershell
$env:DOTENV_CONFIG_PATH = (Resolve-Path tests/.env).Path
corepack pnpm test:full -- --profile smoke --seed 42
```

The runner detects k6 at `C:\Program Files\k6\k6.exe` on Windows or from PATH;
`TEST_K6_PATH` can override the location. Local DBs, test actors, and reports are
retained for diagnosis and can be removed manually after review.

```powershell
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm test:safety
corepack pnpm exec vitest run --maxWorkers=1
```

## Opt-in supported lifecycle

`tests/e2e/lifecycle.test.ts` drives the existing evaluation actor hook, order
API, exact-byte signed payment webhook, restaurant status API, worker-created
offer, rider APIs, SSE snapshot, and final customer order read. It is skipped
unless `TEST_RUN_LIVE_E2E=true`. Before enabling it, manually provision a
disposable local database whose name begins `tomato_test_`, use separate Redis
DBs, start the API with `ENABLE_EVAL_ENDPOINTS=true`, start the worker, apply
migrations, and verify the configured webhook secret matches the test-only
local secret. Set all `tests/.env.example` variables in the process
environment; the unified runner loads dotenv at startup.

```powershell
$env:TEST_TARGET_ACK = "disposable-local"
$env:TEST_API_BASE_URL = "http://127.0.0.1:3100"
$env:TEST_DATABASE_URL = "postgres://tester:local-only@127.0.0.1:5432/tomato_test_local"
$env:TEST_REDIS_URL = "redis://127.0.0.1:6379/14"
$env:TEST_QUEUE_REDIS_URL = "redis://127.0.0.1:6380/14"
$env:TEST_WEBHOOK_SECRET = "local-only-test-secret"
$env:TEST_RUN_LIVE_E2E = "true"
corepack pnpm test:e2e
```

This uses the application's intended signed webhook; external provider checkout
is intentionally skipped/not applicable.
Do not run it without verifying the target and worker manually. It creates
actors/orders and intentionally retains them; use a disposable database, not
the ordinary development DB. No live execution is claimed by this repository
change.

The lifecycle test also connects using `TEST_DATABASE_URL` only for a
transaction-read-only audit. That role must have no INSERT/UPDATE/DELETE
privileges on the application tables; the auditor checks and refuses a
write-capable role.
It audits only the newly returned order and rider IDs.

The report generator exports offline HTML, JSON, CSV, raw k6 summary/log, and
failures. Run `test:report` to rebuild from saved `report-input.json` without
traffic. Unit tests verify escaping and FAIL/INCOMPLETE outcomes; they do not
replace a real smoke report. Reports are gitignored.
