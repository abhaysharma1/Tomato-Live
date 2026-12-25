# Tomato Live

Backend for Tomato Live: order dispatch, live rider tracking, payments, and AI-assisted order support. It is a TypeScript strict, modular-monolith service shipped as one codebase with two independently running processes:

- **API** (`src/api/server.ts`) — Express 5 HTTP API, authentication, SSE tracking, and OpenAPI docs.
- **Worker** (`src/worker/main.ts`) — BullMQ consumers and transactional-outbox publisher for asynchronous dispatch, offer expiry, and reconciliation.

PostgreSQL owns durable business state (orders, payments, offers, capacity counters, idempotency records, outbox). Redis stores ephemeral rider locations/presence, queue transport, and Pub/Sub fanout. Dispatch never runs inside an HTTP request.

## Status

Public repository: [abhaysharma1/Tomato-Live](https://github.com/abhaysharma1/Tomato-Live).

| Area                         | Feature status                                                                                                                                      |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth and roles               | Implemented: customer registration/login, JWT roles and ownership checks, flag-gated evaluator actors                                               |
| Orders and payments          | Implemented: legal state transitions, idempotent creation, signed payment webhooks, replay rejection                                                |
| Rider locations and dispatch | Implemented: Redis GEO/presence, async nearest-rider offers, 30-second expiry, transactional capacity reservation and release                       |
| Tracking and support         | Implemented: authenticated SSE, approximate ETA, ownership-guarded AI tools and deterministic fallback                                              |
| Tests and simulation         | Unit/API/integration/concurrency suites, HTTP simulator, and k6 scripts are available; service-backed and live tests require explicit configuration |
| Bonus features               | Actor-scoped rate limiting implemented; surge-aware dispatch and shared-route batching disabled                                                     |
| Deployment                   | Docker image, Compose, Caddy, and VM bootstrap script available; no live URL or incognito verification recorded                                     |


## Tech stack

| Layer               | Choice                                                                               |
| ------------------- | ------------------------------------------------------------------------------------ |
| Runtime             | Node.js >= 22, TypeScript strict (`NodeNext`)                                        |
| HTTP                | Express 5                                                                            |
| Database            | PostgreSQL 17 via `pg`, parameterized raw SQL, versioned forward-only SQL migrations |
| Location / presence | Redis GEO, sorted sets, hashes, atomic Lua                                           |
| Redis client        | ioredis                                                                              |
| Async jobs          | BullMQ (dispatch, offer-expiry, maintenance queues)                                  |
| Realtime            | SSE + Redis Pub/Sub                                                                  |
| Auth                | JWT (HS256) + bcrypt                                                                 |
| Validation          | Zod                                                                                  |
| API docs            | OpenAPI 3.1 + Swagger UI at `/docs`                                                  |
| Logging             | Pino / pino-http with redaction                                                      |
| AI support          | Provider-configurable tool calling, NVIDIA NIM (OpenAI-compatible Chat Completions)  |
| Tests               | Vitest, Supertest, real PostgreSQL/Redis integration tests                           |
| Tooling             | pnpm 12.30.1 (Corepack), ESLint, Prettier, tsx                                       |


## Prerequisites

- Node.js 22 or newer
- Corepack/pnpm (the repo pins `pnpm@12.30.1`)
- Docker Desktop (for local PostgreSQL and Redis via Docker Compose)

## Getting started

1. Install dependencies:

   ```bash
   corepack pnpm install
   ```

2. Start PostgreSQL and Redis:

   ```bash
   docker compose up -d
   ```

   Compose starts three loopback-only services:

   | Service          | Host port | Purpose                                  |
   | ---------------- | --------- | ---------------------------------------- |
   | `postgres`       | `5432`    | PostgreSQL 17 (`tomato_live` database)   |
   | `redis-location` | `6379`    | Rider locations/presence and Pub/Sub     |
   | `redis-queue`    | `6380`    | BullMQ queues (persistent, `noeviction`) |

3. Create your environment file:

   ```bash
   cp .env.example .env
   ```

   Defaults match Docker Compose. Set `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, and `NVIDIA_API_KEY` as needed. Production validation rejects the built-in local JWT secret and requires a nonempty payment webhook secret. Keep `ENABLE_EVAL_ENDPOINTS=false` for ordinary deployments; enable it only on an isolated evaluation instance. The flag exposes unauthenticated actor creation and is not an admin login.

4. Apply database migrations:

   ```bash
   corepack pnpm db:migrate
   ```

5. Run the API and worker in separate terminals:

   ```bash
   corepack pnpm dev:api
   corepack pnpm dev:worker
   ```

   The API listens on `http://localhost:3000` by default. OpenAPI documentation is served at `http://localhost:3000/docs` and the raw spec at `http://localhost:3000/docs/openapi.json`.

For a one-command deployment on a fresh Ubuntu Lightsail VM, use:

```bash
curl -fsSL \
  https://raw.githubusercontent.com/abhaysharma1/Tomato-Live/main/scripts/deploy-lightsail.sh \
  | sudo bash
```

Before running it, create the VM, attach its static IPv4, and allow inbound
TCP 80 in the Lightsail firewall. The script clones this `main` branch into
`/opt/tomato-live`, installs Docker if needed, creates a protected environment
file with generated secrets on first run, builds and starts the full Compose
stack, and checks API health. No DNS is required; use `http://STATIC-IP/`.
Inspect [`scripts/deploy-lightsail.sh`](scripts/deploy-lightsail.sh) before
running a downloaded script with root privileges.

 PostgreSQL and both Redis services have no published host ports and use persistent volumes. The
migration service must complete before API or worker starts. Configure
off-instance backups and test restoration separately; volumes alone are not
backups. To check status, run
`docker compose --env-file .env.production -f compose.production.yml ps` and inspect logs with
`docker compose --env-file .env.production -f compose.production.yml logs --tail=100 api worker caddy`.
This repository does not provide a verified deployed host or production
credentials.

## Environment variables

See `.env.example` for all values. Validation is performed in `src/config/env.ts` at startup.

| Variable                            | Default                           | Notes                                                                                                                                       |
| ----------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                          | `development`                     | `development`, `test`, or `production`                                                                                                      |
| `HOST` / `PORT`                     | `0.0.0.0` / `3000`                | API bind address                                                                                                                            |
| `LOG_LEVEL`                         | `info`                            | Pino level                                                                                                                                  |
| `DATABASE_URL`                      | local Compose Postgres            | PostgreSQL connection string                                                                                                                |
| `REDIS_LOCATION_URL`                | `redis://localhost:6379/0`        | Location/presence/Pub/Sub Redis                                                                                                             |
| `REDIS_QUEUE_URL`                   | `redis://localhost:6380/0`        | BullMQ Redis                                                                                                                                |
| `ENABLE_EVAL_ENDPOINTS`             | `false`                           | Enables public `POST /api/eval/actors`; isolated evaluation only, otherwise leave disabled                                                  |
| `JWT_SECRET`                        | local-only default                | At least 32 characters; must be explicit in production                                                                                      |
| `JWT_ISSUER` / `JWT_AUDIENCE`       | `tomato-live` / `tomato-live-api` | JWT verification claims                                                                                                                     |
| `PAYMENT_WEBHOOK_SECRET`            | empty                             | Required in production; configure public test value `whsec_aiopen_r2_test` only for isolated evaluation; not hardcoded in app configuration |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | `300`                             | Max webhook timestamp skew                                                                                                                  |
| `DISPATCH_RIDER_COOLDOWN_SECONDS`   | `60`                              | Cooldown for riders whose offer expired; `0` disables                                                                                       |
| `DISPATCH_WORKER_CONCURRENCY`       | `1`                               | Dispatch jobs processed concurrently by this worker process; integer from 1 to 50                                                           |
| `OFFER_EXPIRY_WORKER_CONCURRENCY`   | `1`                               | Offer-expiry jobs processed concurrently by this worker process; integer from 1 to 50                                                       |
| `ETA_ROAD_MULTIPLIER`               | `1.3`                             | Haversine road-distance multiplier for ETA                                                                                                  |
| `ETA_AVERAGE_SPEED_KPH`             | `25`                              | Average rider speed for ETA                                                                                                                 |
| `LLM_PROVIDER`                      | `nvidia-nim`                      | Support provider identifier                                                                                                                 |
| `NVIDIA_API_KEY`                    | empty                             | Required for live LLM tool calling; missing key falls back to deterministic answers                                                         |
| `NVIDIA_NIM_MODEL`                  | see configuration                 | Explicit override; `.env.example` uses `qwen/qwen4-35b-a3b`; startup fallback is defined in `src/config/env.ts`                             |
| `SUPPORT_*_SECONDS`                 | thresholds                        | Delay classification thresholds: restaurant `900`, no rider `120`, delivery `1800`, rider response `120`                                    |

## Scripts

| Command                                    | Description                                       |
| ------------------------------------------ | ------------------------------------------------- |
| `corepack pnpm dev:api`                    | Run API with watch mode                           |
| `corepack pnpm dev:worker`                 | Run worker with watch mode                        |
| `corepack pnpm build`                      | Compile TypeScript to `dist/` and copy migrations |
| `corepack pnpm db:migrate`                 | Apply migrations from source (`tsx`)              |
| `corepack pnpm db:migrate:production`      | Apply compiled migrations from `dist/`            |
| `corepack pnpm start:api` / `start:worker` | Run compiled API / worker                         |
| `corepack pnpm lint`                       | ESLint                                            |
| `corepack pnpm format:check` / `format`    | Prettier check / write                            |
| `corepack pnpm typecheck`                  | Type-check app and tests                          |
| `corepack pnpm test` / `test:watch`        | Vitest run / watch                                |
| `corepack pnpm simulate`                   | Run the HTTP end-to-end simulator                 |
| `corepack pnpm load:location`              | Run k6 rider-location ingestion test              |
| `corepack pnpm load:dispatch`              | Run k6 rider offers polling test                  |
| `sudo bash scripts/deploy-lightsail.sh`    | Bootstrap and deploy on an Ubuntu Lightsail VM    |

## API overview

All authenticated routes use `Authorization: Bearer <JWT>`. JSON fields are `snake_case`, IDs are UUID strings, timestamps are UTC RFC 3339, and money is an integer in minor units. Errors use one envelope:

```json
{ "error": { "code": "...", "message": "...", "request_id": "..." } }
```

Proposed status policy: `400` malformed input, `401` unauthenticated, `403` role/ownership failure, `404` missing resource, `409` conflict/illegal transition/expired offer, `422` business-rule failure, `503` dependency unavailable.

### Health and docs

| Method | Path                 | Description                                          |
| ------ | -------------------- | ---------------------------------------------------- |
| `GET`  | `/health`            | Liveness; returns `{"status":"ok"}`                  |
| `GET`  | `/ready`             | Checks PostgreSQL and location Redis; `200` or `503` |
| `GET`  | `/docs`              | Swagger UI                                           |
| `GET`  | `/docs/openapi.json` | OpenAPI 3.1 document                                 |

### Auth and test hooks

| Method | Path                 | Auth               | Description                                                               |
| ------ | -------------------- | ------------------ | ------------------------------------------------------------------------- |
| `POST` | `/api/auth/register` | public             | `{email, password, display_name}` creates a `CUSTOMER`; `201 {id, token}` |
| `POST` | `/api/auth/login`    | public             | `{email, password}` returns `{id, role, token}`                           |
| `GET`  | `/api/auth/me`       | bearer             | Returns `{id, role}`                                                      |
| `POST` | `/api/eval/actors`   | public, flag-gated | Provision evaluation actors; exact brief shape below                      |

### Test logins and demo access

There are **no pre-seeded accounts or shared live credentials**. Use a fresh,
disposable local database and create the following example customer yourself.
The password below is public demo data, not a production credential.

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"demo.customer@example.test","password":"LocalDemoOnly-2026!","display_name":"Demo Customer"}'

curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"demo.customer@example.test","password":"LocalDemoOnly-2026!"}'
```

Copy the returned token into your API client's bearer authorization field.
Repeating registration for the same email returns `409`; use login afterward.
Tokens expire after one hour. There is no browser login page.

For rider, restaurant, and additional customer access, set
`ENABLE_EVAL_ENDPOINTS=true` in the local `.env`, restart the API, and run:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":37.7,"lng":-122.4},"rider_capacity":2}'
```

Use `riders[i].token`, `restaurants[i].token`, or `customers[i].token` for
that role, and the corresponding `id` in requests. These actors do not have
email/password logins; re-provision when tokens expire. Riders become online
only after sending a location ping. This hook creates no admin; public
registration cannot grant privileged roles. Never commit the returned tokens.
Disable the hook when finished. No deployed test account is claimed.

### Evaluator actor contract

`POST /api/eval/actors` requires `ENABLE_EVAL_ENDPOINTS=true`. Request:

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 1,
  "near": { "lat": 37.7, "lng": -122.4 },
  "rider_capacity": 2
}
```

Response (`201`):

```json
{
  "riders": [{ "id": "<uuid>", "token": "<jwt>", "capacity": 2 }],
  "restaurants": [{ "id": "<uuid>", "token": "<jwt>" }],
  "customers": [{ "id": "<uuid>", "token": "<jwt>" }]
}
```

Bounds: riders `0–100`, restaurants `0–50`, customers `0–100`, capacity `1–10`. Provisioning is transactional; restaurants are placed near `near`.

### Orders

| Method | Path                     | Auth                   | Description                                                 |
| ------ | ------------------------ | ---------------------- | ----------------------------------------------------------- |
| `POST` | `/api/orders`            | customer               | Requires `Idempotency-Key` header; creates a `PLACED` order |
| `GET`  | `/api/orders/:id`        | participant            | Returns order state including `id`, `status`, `total`       |
| `POST` | `/api/orders/:id/status` | restaurant/rider/admin | Advance status through the state machine                    |

Create request (`total_minor` is client-supplied integer minor units, returned as `total`):

```json
{
  "restaurant_id": "<uuid>",
  "delivery_location": { "lat": 37.7, "lng": -122.4 },
  "total_minor": 1234
}
```

- Replaying the same `Idempotency-Key` with the same canonical body returns the originally stored response (`201`); reusing a key with a different body returns `409`.
- Legal path: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`. `ACCEPTED` requires a successful payment. Restaurant owns `ACCEPTED`/`READY`; assigned rider owns `PICKED_UP`/`DELIVERED`.
- Cancellation: customer before `ACCEPTED`; restaurant/admin before `PICKED_UP`. Cancellation releases reserved or active capacity atomically and marks paid orders/payments `REFUND_PENDING`.
- `READY` inserts an `ORDER_READY` outbox event atomically; the worker performs dispatch.

Example:

```bash
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"restaurant_id":"<uuid>","delivery_location":{"lat":37.7,"lng":-122.4},"total_minor":1234}'
```

### Payments webhook

`POST /api/payments/webhook` is unauthenticated but signature-verified. Body:

```json
{
  "id": "<provider-event-id>",
  "type": "payment.succeeded",
  "data": { "order_id": "<uuid>", "amount": 1234 }
}
```

Header: `X-Signature: t=<unix-seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The signature is computed over the exact raw request bytes. Timestamps outside `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` are rejected. A valid event marks the payment succeeded in one transaction; it does **not** auto-accept the order. Every repeated provider event ID is rejected with `409`, including identical replays. Forged/stale/future signatures fail; wrong amounts and invalid payment states are rejected (signed business rejections are recorded as `REJECTED`).

### Rider locations, offers, and dispatch

| Method | Path                                     | Auth       | Description                                                                                         |
| ------ | ---------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `POST` | `/api/riders/:id/location`               | owns rider | `{lat, lng, speed?, heading?}`; `204`; marks rider online                                           |
| `GET`  | `/api/riders/:id/offers`                 | owns rider | Exact shape `{"offers":[{"offer_id","order_id"}]}` for own unexpired pending offers                 |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | owns rider | Accepts a pending unexpired offer; `200 {offer_id, order_id, rider_id, dispatch_status:"ASSIGNED"}` |

Location pings update Redis only (GEO index, last-seen, latest location) via one atomic Lua script with Redis server time; no SQL is written per ping. Riders silent for 60 seconds go offline; stale riders are excluded from candidates. Redis failures return `503` and never assume a rider is online.

Dispatch flow:

1. A `READY` order's outbox event becomes a BullMQ `dispatch` job.
2. The worker searches Redis GEO at 2, 5, and 10 km from the restaurant, nearest-first and fresh within 60 seconds, rechecking presence immediately before reservation.
3. For a candidate, a PostgreSQL transaction locks the order, verifies `READY`/unassigned/no pending offer and cooldown, then conditionally increments `reserved_slots` only when `reserved_slots + active_orders < capacity`, inserts a `PENDING` offer with `expires_at = DB clock + 30s`, marks dispatch `OFFERED`, and writes the `OFFER_CREATED` outbox event. All steps commit or roll back together.
4. If no candidate is eligible, the order remains `READY` and the dispatch job retries in 5–10 seconds.

Offers expire after 30 seconds of database time. Late acceptance returns `409` even if the expiry job is delayed. Expiry releases exactly one reservation and emits `OFFER_EXPIRED` to dispatch the next candidate. Duplicate successful acceptance returns the existing assignment without changing counters. Accepted riders who go offline remain assigned in this version.

### Live tracking (SSE)

`GET /api/orders/:id/track` requires a bearer token (customer owner, restaurant participant, assigned rider, or admin) and responds with `text/event-stream`. Proposed event names:

- `tracking.snapshot` — initial/reconciled snapshot with `order_id`, `status`, `timestamp`, `rider_location` (`lat`, `lng`, `received_at`, or `null`), `stale`, `eta_seconds` (or `null`), and `approximate: true`.
- `order.status` — order status change with order/rider IDs and timestamp.
- `rider.location` — rider position update with order/rider IDs and timestamp.

The stream sends a heartbeat comment every 15 seconds, reconciles a fresh snapshot every 30 seconds, closes cleanly on disconnect, and bounds slow-client buffering (32 frames). Pub/Sub fanout uses one subscriber connection per API process so multiple API replicas receive events.

ETA is approximate: Haversine distance × `ETA_ROAD_MULTIPLIER` / `ETA_AVERAGE_SPEED_KPH`. Before pickup it includes rider → restaurant → customer plus a 300-second pickup buffer; after pickup it includes rider → customer only. Unassigned or stale riders have no ETA; delivered orders report `0`.

Example:

```bash
curl -N http://localhost:3000/api/orders/<uuid>/track \
  -H "Authorization: Bearer $CUSTOMER_TOKEN"
```

### AI support

`POST /api/support/ask` requires authentication. Request: `{ "order_id": "<uuid>", "question": "<1–1000 chars>" }`. Proposed response:

```json
{
  "answer": "The recorded order status is PICKED_UP. Approximate ETA: 420 seconds.",
  "order_id": "<uuid>",
  "status": "PICKED_UP",
  "delay_reason": "ON_SCHEDULE",
  "eta_seconds": 420
}
```

The provider (NVIDIA NIM, OpenAI-compatible function calling) can call read-only tools `get_order_details`, `get_rider_tracking`, `get_dispatch_details`, and `classify_delay`. Every tool independently enforces order ownership and cannot switch order IDs, run arbitrary SQL, or mutate state. The model's prose is never returned: `answer`, `status`, `delay_reason`, and `eta_seconds` are constructed from verified server-side tool results. Delays are classified deterministically as one of `PAYMENT_PENDING`, `RESTAURANT_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_NOT_RESPONDING`, `RIDER_OFFLINE`, `DELIVERY_DELAY`, `ON_SCHEDULE`, or `UNKNOWN`. Provider errors or a missing `NVIDIA_API_KEY` fall back to deterministic answers. Each provider HTTP request has an 8-second timeout, not an overall support-request deadline; consultation allows at most four tool calls across four iterations.

## AI usage log

This disclosure separates AI assistance during development from the runtime
support feature. It is not a reconstructed prompt transcript.

| Scope / date                    | AI usage                                                                                                                                           | Evidence and limits                                                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Earlier development             | Local progress records describe agent-assisted planning, implementation, tests, debugging, and a switch from Gemini to NVIDIA NIM                  | A complete historical model/prompt/session inventory is unavailable; no exact historical prompts or model attribution are invented     |
| December 26, 2026 audit         | OpenCode assistant (GPT-6.1 Sol) inspected repository visibility/history, documentation, required routes/tool names, and ran redacted secret scans | Gitleaks 8.30.1 found no leaks in the scanned Git history and tracked snapshot; this is not proof that every possible secret is absent |
| December 26, 2026 documentation | The same assistant updated this README and authored root `Architecture.md` from source, SQL migrations, and existing project records               | Documentation changes only; existing application changes were left untouched; no deployment or live account was fabricated             |
| Runtime support                 | NVIDIA NIM performs native function calling using `NVIDIA_NIM_MODEL`                                                                               | Four allowlisted read-only tools; server-rendered facts and fallback, not unrestricted model-generated answers                         |

New development sessions should record the date, tool/model when known,
scope, relevant files, and actual verification results. Do not include secrets,
bearer tokens, private prompts, or customer data. Prior local provider smoke
tests are historical evidence, not a claim that the provider was retested for
this documentation update.

## Architecture and guarantees

- **Modular monolith, API/worker boundary**: feature modules (`auth`, `orders`, `payments`, `locations`, `dispatch`, `tracking`, `support`) follow routes → controllers → services → repositories; repositories hold parameterized SQL only.
- **PostgreSQL is final authority** for assignment and capacity. Partial unique indexes permit at most one `PENDING` and one `ACCEPTED` offer per order. Rider counters satisfy `reserved_slots >= 0`, `active_orders >= 0`, and `reserved_slots + active_orders <= capacity`.
- **Consistent lock order** for order/offer mutations: order → offer(s) → rider(s), with rider IDs sorted when multiple are involved. Acceptance checks `clock_timestamp() < expires_at` after acquiring locks.
- **No locks held during external calls**: Redis lookups, queue insertion, Pub/Sub, and LLM calls happen outside database transactions. Bounded retries handle transient deadlocks/serialization failures.
- **Transactional outbox**: mutations and outbox rows commit atomically. Publishers claim rows with `FOR UPDATE SKIP LOCKED` and a 60-second lease, commit, then enqueue with stable outbox UUID job IDs. Delivery is at-least-once with idempotent consumers.
- **Reconciliation**: the worker republishes unpublished outbox rows once per second and reconciles READY/unassigned orders and expired pending offers every 30 seconds, covering queue/Redis loss.
- **Migrations**: `NNNN_name.sql` files are applied forward-only with SHA-256 checksum ledger, advisory lock serialization, per-migration transaction, and rejection of modified/missing applied files. Never edit an applied migration; add a new version.
- **Logging/redaction**: structured Pino logs include request/job and entity IDs, outcome, elapsed time, retry, and error codes. Tokens, passwords, authorization, signatures, raw bodies, secrets, and precise customer locations are redacted; successful high-frequency pings are sampled at debug level.

The public architecture reference is [Architecture.md](Architecture.md).
The implemented schema is in
[`src/db/migrations`](src/db/migrations), and the executable API specification
is in [`src/api/openapi.ts`](src/api/openapi.ts) and served at `/docs`.
Additional planning, contract, progress, and measurement records exist locally
under `docs/`, which is ignored by Git; those files are not prerequisites for
following this README from a fresh clone.

## Testing

```bash
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm format:check
corepack pnpm test
```

Unit/API tests run without external services. PostgreSQL and Redis integration tests run only when test URLs are set; otherwise they are skipped:

```bash
TEST_DATABASE_URL=postgres://tomato:tomato_dev_only@localhost:5432/tomato_live \
TEST_REDIS_URL=redis://localhost:6379/0 \
corepack pnpm test
```

Integration tests create isolated schemas and real Redis keys against the configured services. For full integration/concurrency runs, sequential execution is recommended because parallel Vitest workers previously hit timeouts:

```bash
corepack pnpm exec vitest run --maxWorkers=1
```

Coverage includes 100 concurrent identical order creates, idempotency conflicts, payment signature/forgery/replay/amount handling, Redis ping/cleanup races, 20 concurrent same-order dispatch jobs, 100 orders racing for one capacity-2 rider, 50 duplicate accepts, accept/expiry/cancel races, duplicate delivery, outbox recovery, two-replica SSE delivery and reconnect, and support ownership/grounding with deterministic fallbacks. The current versioned migrations are `src/db/migrations/0001_initial_schema.sql` and `0002_dispatch_attempts.sql`.

## Simulator and load tests

Start the API and worker with `ENABLE_EVAL_ENDPOINTS=true`, and set
`PAYMENT_WEBHOOK_SECRET` to the same value in the simulator environment. The
simulator provisions riders/customers/restaurants only through
`POST /api/eval/actors`, then uses the actual location, order, signed payment,
status, offers, accept, and delivery HTTP APIs. Default scenario: 100 riders,
200 orders, capacity 2, 5-second rider pings. It logs summary throughput,
request latency percentiles, and a PostgreSQL assignment/capacity/remaining-READY
audit. No performance target is asserted without a completed run.

```powershell
$env:ENABLE_EVAL_ENDPOINTS = "true"
$env:PAYMENT_WEBHOOK_SECRET = "local-simulator-secret"
$env:SIM_BASE_URL = "http://localhost:3000"
corepack pnpm simulate
```

Options: `SIM_ORDERS`, `SIM_RIDERS` (evaluator hook supports at most 100),
`SIM_CAPACITY`, `SIM_ORDER_CONCURRENCY`, `SIM_ACCEPT_PERCENT`, `SIM_PING_MS`, `SIM_TRAVEL_MS`,
`SIM_OFFLINE_PERCENT`, `SIM_NO_RESPONSE_PERCENT`, `SIM_LAT`, `SIM_LNG`, and
`SIM_DATABASE_URL`. A 300-order/120-second attempt can be configured with
`SIM_ORDERS=300`; the simulator does not guarantee completion inside that
window, which depends on the running dispatch service and scenario.

k6 scripts are in `scripts/k6/`. They provision actors through the evaluator
hook during setup, so `ENABLE_EVAL_ENDPOINTS=true` is required on the API.
Override `BASE_URL`, `VUS`, and `DURATION`; defaults target 100 VUs and two
minutes. The location scenario pings every five seconds; the dispatch scenario
polls the exact offers endpoint.
Install k6 separately; it is not a Node dependency. Both k6 scenarios emit
standard request duration/throughput/error metrics plus custom latency metrics.

## Limitations / not yet implemented

- Simulator and k6 scripts are implemented. Historical local measurement records are not deployment or external evaluator results; rerun the scripts against your configured environment.
- Surge-aware assignment and route-aware batching are intentionally disabled. Redis-backed rate limiting is implemented and enabled by default.
- The production image and Compose/Caddy deployment configuration are provided, and the repository is public. A live URL, incognito check, external evaluator run, and backup/restore drill remain unverified.
- Evaluator payload details left unspecified by the brief are implementation proposals; the API overview above and `/docs` describe the implemented shapes, not a verified evaluator pass.
- No frontend.
