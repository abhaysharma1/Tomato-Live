# Testing-suite progress

## Status

**Implementation phases 1–5 — implemented; runtime acceptance gates incomplete.**
The test inventory, opt-in lifecycle, SQL audit, bounded k6 entry point,
orchestrator, and report pipeline are present. Local Docker PostgreSQL/Redis,
the API/worker, and k6 were exercised against fresh disposable databases.
This file tracks only the testing suite;
`docs/PROGRESS.md` remains the canonical project tracker.

## Phase 1 — Inspect and prepare

- Read `docs/testing/STARTING_PROMPT.md`, `docs/testing/TESTING_PLAN.md`, project
  instructions, root README/package/environment files, actual API routes,
  validators, services, worker/queue code, migrations, and existing tests.
- Added `tests/API_COVERAGE.md` with implemented endpoints, auth/roles, state
  transitions, prerequisites, actual tables/columns, existing coverage and
  explicit gaps.
- Added `tests/config.ts`, `.env.example`, `helpers/api-client.ts`, README, and
  safety tests. Test configuration only allows loopback HTTP and a database
  name beginning `tomato_test_`, requires explicit acknowledgement, rejects
  production mode, and disallows stress/full-day.
- Root test commands now include `tests/**/*.test.ts`; reports and private
  test artifacts are ignored.
- Checks passed: `corepack pnpm typecheck`, `corepack pnpm lint`,
  `corepack pnpm format:check`, `corepack pnpm test:safety` (14 tests),
  `corepack pnpm exec vitest run --maxWorkers=1` (75 passed, 9 skipped),
  `git diff --check`. Skips include DB/Redis-dependent tests, the opt-in
  lifecycle, and the real-Redis tracking check when no Redis URL is supplied.
- Gate limitations: no catalog/menu/address browsing, restaurant inbox/reject,
  or refund execution API exists. External provider checkout is N/A per the
  intended signed-webhook contract; it is not claimed as sandbox evidence. SSE
  is not covered in k6.

## Phase 2 — Functional lifecycle

- Planned/live test: evaluation actor provisioning, customer order creation
  with idempotency key, exact raw-body HMAC webhook, restaurant accept/ready,
  worker-driven rider offer, rider accept/pickup/location/delivery, and final
  API state check. All actions use real existing HTTP interfaces.
- Test is opt-in and requires a disposable local target. Signed webhook is the
  backend's existing supported test mechanism; it is not a real checkout or
  provider-sandbox test. Full phase gate therefore remains INCOMPLETE even if
  this supported lifecycle test passes.
- Added `tests/e2e/lifecycle.test.ts` and `corepack pnpm test:e2e`. It is skipped
  by default. Initial live execution exposed a lazy Redis subscriber connection
  failure and a second-response error in the SSE route. Fixed the hub to await
  subscriber connection and moved subscription setup before SSE headers. The
  lifecycle now passes against a fresh disposable API DB and isolated Redis DB,
  including a real `tracking.snapshot` SSE event. The worker-offer wait remains
  90 seconds because periodic reconciliation can take about 30 seconds.
  Fixtures are retained; run only against disposable DBs.
- Negative cases currently covered by existing unit/integration tests include
  auth/ownership, invalid states, signature failures, amount mismatch, webhook
  replay, cancellation, capacity contention, and tracking access. Existing
  tests are not evidence of a provider checkout or real multi-process
  deployment.

## Phase 3 — Concurrency and SQL

- Added `tests/verification/database-checks.ts`: parameterized, run-scoped
  checks for missing acknowledged orders, duplicate accepted assignments,
  rider capacity, order/accepted-offer consistency, and payment amount/status.
  It requires a `tomato_test_*` database and refuses a role with write grants
  on `orders`; checks run inside a read-only transaction with statement timeout.
- Added auditor unit tests including a deliberate nonzero invariant count; the
  test proves the result is `FAIL`, not zero/pass.
- The lifecycle test invokes the auditor after delivery if explicitly enabled.
- A real read-only audit role and local audit ran after load; run-scoped
  DB01–DB05 checks were emitted. Other existing race tests remain in
  `test/integration`; the unified runner can invoke them when a separate
  writable fixture database is configured.
- The full smoke run passed the lifecycle and existing concurrency suites, then
  emitted passing DB01–DB05 checks after load.

## Phase 4 — k6 load (implemented; smoke runtime-verified)

- Added `tests/load/main.js`, one k6 entry point with simultaneous bounded
  customer arrival and rider-activity scenarios. It provisions through the
  gated actor hook and drives order creation, signed webhook, restaurant
  statuses, Redis-backed location pings, offers, acceptance, pickup and delivery
  via existing APIs. IDs/outcomes are logged for bounded run-scoped reporting.
- Rider activity pings every five seconds and continues through configured
  drain; travel delay and profile/rate/VUs are configurable by the runner.
- No DB access from k6. Expired-offer `409` is recorded as an expected business
  race. Metrics cover HTTP latency/failure rate, dropped iterations, order
  funnel, and assignment/delivery counts. The runner collects 10-second
  logical-order and HTTP request throughput buckets from tagged k6 counters.
- Limitations: no provider checkout, catalog, restaurant inbox, live SSE stream
  assertions or route-by-route backend timing guarantees. Restaurant actors are
  partitioned by customer VU up to the 50-actor hook cap. Stress/full-day are
  refused; normal/peak require explicit local authorization.
- k6 was found at `C:\Program Files\k6\k6.exe` (not on PATH), and a bounded
  smoke load ran against the disposable local API. It sent 452 requests over
  the 20-second customer-arrival interval plus a 60-second rider drain:
  20 orders created, 20 webhooks succeeded, 20 orders READY, and no HTTP
  failures or dropped iterations. These are local smoke observations, not
  production capacity claims.
- Full run `2026-12-22T21-24-30-840Z-6d675f68` passed k6 and emitted DB01–DB05.
  It recorded 470 HTTP requests, 0 failures, 0 dropped iterations, and 21
  orders created/paid/ready. Report status is INCOMPLETE because explicit
  coverage limitations remain.

## Phase 5 — Unified execution and reporting (implemented; runtime-verified partially)

- Added `tests/run.ts`, `test:full`, and `test:report` with smoke/normal/peak
  profiles and `--seed` support. Full orchestration runs
  preflight, opt-in lifecycle, existing race suites against a separate fixture
  DB, load, and run-scoped SQL audit; a failed/blocked functional or concurrency
  gate prevents proceeding to load.
- Added offline `report.html`, `summary.json`, redacted config, checks,
  latency/throughput/order/dispatch/payment CSVs, failures, k6 summary and log.
  Reports are rebuilt from saved `report-input.json` without rerunning traffic.
  Status is FAIL for critical failed checks, INCOMPLETE for blocked/missing
  evidence or coverage limitations, and PASS only when all applicable gates
  have evidence.
- Unit tests verify HTML/CSV escaping, measured summary propagation,
  INCOMPLETE status and deliberate critical FAIL.
- Verified a fail-closed runner attempt with missing target config: generated
  all report artifacts, JSON/CSV parsed, and the command returned nonzero with
  INCOMPLETE. Rebuilt that report independently via `test:report`; it remained
  INCOMPLETE and nonzero as designed.
- Latest fail-closed command:
  `$env:TEST_TARGET_ACK=''; corepack pnpm test:full -- --profile smoke --stage load --seed 42`
  returned nonzero/INCOMPLETE without contacting an API. Run ID
  `2026-12-22T21-01-40-538Z-6ee836ff`; independent report rebuild and all CSV/JSON
  parsing passed. This is safety/report-path evidence only, not load evidence.
- Smoke-load report `2026-12-22T21-13-10-328Z-a1065710` has `LOAD_K6=PASS` and
  DB01–DB05 emitted; overall status is `INCOMPLETE` because coverage limitations
  remain. An earlier attempt exposed an ID parsing issue with k6's timestamped
  console messages; parsing was corrected and the subsequent report included
  the load evidence. The full runner still stops before load when lifecycle
  fails.
- Full smoke run `2026-12-22T21-10-47-060Z-b0f52dc5` failed at SSE tracking and
  did not run load, as designed. No complete PASS is claimed.
- After the SSE fix, full run `2026-12-22T21-24-30-840Z-6d675f68` passed
  PREFLIGHT, F_LIFECYCLE, C_RACES, LOAD_K6, and DB01–DB05. The CLI returned
  nonzero with INCOMPLETE because known coverage limitations remain.

## Safety and remaining blockers

- Never run against production, shared DB, real payment credentials or customer
  data. Require explicit disposable-local settings and a test DB identity.
- The signed payment webhook is the intended payment interface and is covered.
  External provider checkout/settlement is explicitly N/A and is not claimed.
- Actor hook limits are riders 100, restaurants 50, customers 100.
- No external/evaluator compatibility, deployment, or performance claim.
- Default behavior should stay low-risk; larger profiles require an explicitly
  authorized isolated target and safety ceiling.

## Latest verification

- `corepack pnpm typecheck` — passed.
- `corepack pnpm lint` — passed.
- `corepack pnpm format:check` — passed after the latest parser/report edits.
- `corepack pnpm test:safety` — passed, 14 tests.
- `corepack pnpm exec vitest run --maxWorkers=1` — passed, 15 files and 75
  tests; 3 files/9 tests skipped (DB/Redis-dependent, opt-in lifecycle, and
  real-Redis tracking integration without a configured URL).
- `$env:TEST_REDIS_URL='redis://127.0.0.1:6379/14'; corepack pnpm exec vitest run test/integration/tracking.test.ts --maxWorkers=1` — passed, 5/5 tests against local Redis.
- `git diff --check` — passed; Git emitted only configured LF→CRLF notices.
- `corepack pnpm typecheck` — passed.
- `corepack pnpm lint` — passed.
- `corepack pnpm test:safety` — passed, 14 tests.
- `corepack pnpm exec vitest run --maxWorkers=1` — passed, 15 files and 75
  tests; 3 files/8 tests skipped (7 DB/Redis dependent, 1 opt-in lifecycle).
- Local k6 smoke and read-only SQL audit ran. The live lifecycle uncovered an
  SSE/Redis subscriber failure. No concurrency stage or full PASS was achieved.
- External provider sandbox is not applicable to the intended webhook-only
  contract and was not run.
