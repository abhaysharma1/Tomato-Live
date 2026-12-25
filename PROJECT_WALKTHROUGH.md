# Tomato Live — engineering walkthrough

Tomato Live is a backend for a single-city food-delivery operation. It accepts orders, records payment, waits for the restaurant to mark food ready, offers the order to a nearby rider, and streams delivery progress and an approximate ETA. Its main correctness requirement is that **an order gets at most one rider and a rider never exceeds capacity**, even when multiple requests and workers race.

**The key to the system:** PostgreSQL decides what is true about the order; location Redis tells the system what it last saw about the rider; BullMQ on a separate queue Redis tells the worker what to attempt next. A queued job or a nearby GPS point is never proof that an order has been assigned.

This guide describes the repository's implementation. Start with [one order end to end](#follow-one-order-end-to-end) to see how the components work together. [`REQUIREMENTS.md`](REQUIREMENTS.md) is the original brief; [`API_CONTRACT.md`](API_CONTRACT.md) distinguishes brief-mandated interfaces from payloads the project chose. The brief's 50,000 orders/day is operating context. [Recorded tests](#testing-and-measured-results) are local evidence; there is no verified production capacity or external evaluator result in the repository.

## Contents

1. [System architecture and stack](#system-architecture-and-stack)
2. [Follow one order end to end](#follow-one-order-end-to-end)
3. [Where PostgreSQL and Redis are used](#where-postgresql-and-redis-are-used)
4. [PostgreSQL data model and transactions](#postgresql-data-model-and-transactions)
5. [HTTP, authentication, and API surface](#http-authentication-and-api-surface)
6. [Order and payment workflow](#order-and-payment-workflow)
7. [Workers, queues, and the transactional outbox](#workers-queues-and-the-transactional-outbox)
8. [Rider GPS, Redis GEO, and nearest-rider search](#rider-gps-redis-geo-and-nearest-rider-search)
9. [Dispatch, capacity, and offer races](#dispatch-capacity-and-offer-races)
10. [Live tracking and ETA](#live-tracking-and-eta)
11. [Grounded AI support](#grounded-ai-support)
12. [Configuration, startup, and deployment](#configuration-startup-and-deployment)
13. [Testing and measured results](#testing-and-measured-results)
14. [Failure behavior and current limits](#failure-behavior-and-current-limits)
15. [Walkthrough questions and answers](#walkthrough-questions-and-answers)
16. [Source and documentation map](#source-and-documentation-map)

## System architecture and stack

```text
  Customer, restaurant, rider                    Mock payment sender
              │ HTTP / SSE                             │ signed HTTP
              └─────────────────────┬──────────────────┘
                                    ▼
                            Express API process ───────► NVIDIA NIM
                                    │                     optional support
                        ┌───────────┴───────────┐
                        ▼                       ▼
                 PostgreSQL 17              Location Redis 7
                 actors, orders,            GPS, presence, rate limits,
                 payments, offers,          tracking cache and Pub/Sub
                 capacity, outbox
                        ▲                       ▲
                        └───────────┬───────────┘
                                    │
                             Worker process ◄────────────► Queue Redis 7
                             publish, dispatch,             BullMQ transport
                             expire, reconcile
```

The API and worker are **two independently running processes from one codebase and image**. This is a modular monolith: feature boundaries live in the code, and both processes operate on the same domain schema. There is no HTTP hop from orders to a separate dispatch service. The API can commit `READY` while the worker is busy; the worker can catch up from the outbox. The API connects to both Redis services at startup, although BullMQ jobs are produced and consumed by the worker.

| Layer             | Implementation                                                          | Why it matters                                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime           | Node.js 22+, strict TypeScript, ES modules (`NodeNext`), `pnpm`         | One runtime and dependency lockfile for API, worker, tooling, and tests.                                                                                |
| HTTP              | Express 5, Zod, OpenAPI 3.1, Swagger UI                                 | Routes validate untrusted input and call domain code. Swagger UI and the JSON spec make the HTTP contract inspectable.                                  |
| Durable data      | PostgreSQL 17 through `pg`; parameterized SQL; versioned SQL migrations | Transactions, row locks, constraints, and indexes are explicit. Assignment and payment do not depend on a process-local lock.                           |
| Fast data         | Redis 7 through ioredis; GEO, sorted sets, hashes, sets, Lua, Pub/Sub   | Position changes frequently and only the latest reading is needed. Redis can search by distance and fan out data without a SQL write for each ping.     |
| Jobs              | BullMQ on separate persistent, `noeviction` queue Redis                 | Queue data has a separate lifecycle from location data. It supports delayed expiries, retryable work, and per-worker concurrency.                       |
| Tracking          | SSE over HTTP and Redis Pub/Sub across instances                        | The server pushes progress to a viewer; the viewer sends commands through the existing HTTP API. There is no bidirectional tracking protocol to manage. |
| Auth and logging  | `jsonwebtoken`, `bcryptjs`, Pino, `pino-http`                           | JWTs carry role and resource claims; bcrypt hashes passwords; request and job logs correlate work without routinely exposing sensitive fields.          |
| Support           | NVIDIA NIM's OpenAI-compatible function-calling API, via `fetch`        | The provider may request a limited set of facts; application code authorizes the reads, classifies delays, and writes the answer.                       |
| Developer tooling | tsx, ESLint, Prettier, Vitest, Supertest, k6, TypeScript simulator      | Watch mode, static checks, HTTP and dependency-backed tests, and workload simulation.                                                                   |
| Deployment        | Multi-stage Docker build, Docker Compose, Caddy                         | One app image runs HTTP, the worker, or a one-shot migration. A single VM is the documented initial target.                                             |

### Why these boundaries?

- **Modular monolith instead of independent services:** the order, offer, and rider capacity can share a database transaction. It avoids introducing network calls or distributed transactions at the most contention-sensitive boundary. API and worker load can still be tuned separately.
- **PostgreSQL plus Redis instead of one store doing everything:** PostgreSQL can retain durable evidence and enforce invariants; Redis can absorb short-lived, high-frequency location traffic and rank candidates. The cost is operating two kinds of storage and explicitly handling their different failure modes.
- **Redis GEO instead of a routing engine:** dispatch needs an inexpensive nearby-candidate query. Coordinates and radius are sufficient for that first pass. A routing engine would offer better travel estimates and route choices, with new data and service dependencies.
- **SQL instead of an ORM:** the important queries use conditional updates, partial indexes, row locks, database timestamps, and `SKIP LOCKED`. The trade-off is that query changes, result types, and migrations are maintained explicitly.
- **Outbox instead of enqueueing from the HTTP handler:** a database commit and a Redis command cannot be one local SQL transaction. Writing the event with the order gives recovery a durable source after either process restarts.

## Follow one order end to end

This example follows the same path as [`tests/e2e/lifecycle.test.ts`](../tests/e2e/lifecycle.test.ts): one customer, one restaurant, and one nearby rider with capacity `1`. The order total is `2341` minor units. No frontend or external payment account is involved. It is the combination of **separate actor requests, asynchronous worker work, and a read-only customer view** that delivers the order.

```text
Eval client ── create 1 customer, 1 restaurant, 1 rider ──► API → PostgreSQL
Rider ──────── send first nearby GPS point ────────────────► API → Location Redis
Customer ───── create order with Idempotency-Key ──────────► API → SQL PLACED
Mock sender ── report signed payment success ──────────────► API → SQL SUCCEEDED
Restaurant ─── accept order, mark food READY ──────────────► API → SQL + outbox
                                                                      │
                                                        publisher → BullMQ
                                                                      │
                                     Location Redis ← GEO search ← worker
                                                                      │
                                     SQL PENDING offer + reservation ◄┘
                                                   │
Rider ──────── poll offers, accept before expiry ───┴─────────────► SQL ASSIGNED
Rider ──────── confirm pickup, send next GPS point ───────────────► SQL + Redis
Customer ◄──── snapshot, location, status, ETA ── SSE ───────────── API
Rider ──────── confirm delivery ──────────────────────────────────► SQL DELIVERED
Customer ───── read final order ──────────────────────────────────► API → SQL
```

### Request-by-request trace

Keep the returned **customer token**, **restaurant token and profile ID**, and **rider token and profile ID** separate. Use the customer token to create and track, the restaurant token to accept/prepare, and the rider token for location, offers, and delivery. Each `<order-id>` below is the UUID returned by order creation, not an actor ID.

| Step                               | What the actor or process actually does                                                                                                                                                                                                                       | What changes and what you can observe                                                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Provision and announce presence | Send `POST /api/eval/actors` with `{"riders":1,"restaurants":1,"customers":1,"near":{"lat":37.7749,"lng":-122.4194},"rider_capacity":1}`. The rider then sends `POST /api/riders/<rider-id>/location` with `{"lat":37.7749,"lng":-122.4194}` and their token. | The hook returns `201` after creating SQL actors; the ping returns `204` after writing Redis. Only the ping makes the rider eligible by freshness. During a manual run send fresh pings if more than 60 seconds may elapse.  |
| 2. Place                           | Customer sends `POST /api/orders`, a new `Idempotency-Key`, and `{"restaurant_id":"<restaurant-id>","delivery_location":{"lat":37.7759,"lng":-122.4184},"total_minor":2341}`.                                                                                 | `201` includes the order UUID and `PLACED / PENDING / NOT_READY`. SQL has the order, history, and stored create response. No offer is pending.                                                                               |
| 3. Pay                             | The mock sender posts `payment.succeeded` to `POST /api/payments/webhook`, signing the original body containing that order ID and `amount:2341`.                                                                                                              | `200 {"received":true}` means SQL committed the payment. `GET /api/orders/<order-id>` still shows `PLACED`, now with payment `SUCCEEDED`.                                                                                    |
| 4. Prepare                         | The owning restaurant makes two `POST /api/orders/<order-id>/status` calls: `{"status":"ACCEPTED"}`, then `{"status":"READY"}`.                                                                                                                               | The second response is `READY / SUCCEEDED / WAITING` from the status transaction. SQL also has `ORDER_READY` in the outbox. The `200` does not mean there is already a rider.                                                |
| 5. Offer                           | The outbox publisher queues `dispatch-order`; the worker reads SQL, searches Redis GEO around the restaurant, and wins a SQL reservation on the nearby rider.                                                                                                 | SQL changes dispatch to `OFFERED`, inserts the pending offer, and moves rider counters from `(0 reserved, 0 active)` to `(1, 0)`. `OFFER_CREATED` later schedules the expiry job.                                            |
| 6. Accept                          | Rider polls `GET /api/riders/<rider-id>/offers`, finds the `offer_id` for this order, and calls `POST /api/riders/<rider-id>/offers/<offer-id>/accept` before the SQL deadline.                                                                               | `200` with `dispatch_status: "ASSIGNED"`. SQL converts counters to `(0, 1)` and records the rider. Fulfillment is still `READY`.                                                                                             |
| 7. Pick up and track               | Rider posts `{"status":"PICKED_UP"}` to the order status route and sends another GPS point. The customer opens `GET /api/orders/<order-id>/track` with their token.                                                                                           | SQL records pickup; Redis holds the new position. SSE supplies a full snapshot, now estimating rider-to-customer travel without pickup buffer. A viewer who was already watching can receive the location and status events. |
| 8. Optional support check          | Customer posts `{"order_id":"<order-id>","question":"Where is my order?"}` to `POST /api/support/ask` while delivery is active.                                                                                                                               | The API reads the same SQL order/dispatch records and Redis tracking facts. It returns the recorded stage and any available ETA. NVIDIA credentials are optional.                                                            |
| 9. Complete                        | Rider posts `{"status":"DELIVERED"}`. Customer reads `GET /api/orders/<order-id>` again.                                                                                                                                                                      | SQL records delivery and releases the active slot to `(0, 0)`. The final read is `DELIVERED / SUCCEEDED / ASSIGNED`, with `total:2341`. A fresh tracking snapshot reports `eta_seconds:0`.                                   |

The deliberate waiting point is between steps 4 and 6. If the rider never accepts, expiry frees the **reservation**, sets dispatch back to `WAITING`, and asks the worker to try again. If the rider accepts and then stops sending GPS, SQL retains the **active assignment** and the snapshot marks tracking stale. A successful `READY` response, an offer, an accepted assignment, and a fresh location are four different observations.

### Run the existing lifecycle locally

These PowerShell commands use the repository's existing opt-in test against a disposable loopback target. The setup script creates fresh PostgreSQL test databases, migrates the API database, adds a read-only audit role, and writes private settings to gitignored `tests/.env`. It uses a selected Redis database number on the two local Redis instances and does not flush Redis.

From the repository root, with Docker running:

```powershell
corepack pnpm install
docker compose up -d --wait
.\tests\setup-local.ps1
```

Start the API in one terminal:

```powershell
$env:DOTENV_CONFIG_PATH = (Resolve-Path ".\tests\.env").Path
corepack pnpm dev:api
```

Start the worker in another terminal, pointing at the same configuration:

```powershell
$env:DOTENV_CONFIG_PATH = (Resolve-Path ".\tests\.env").Path
corepack pnpm dev:worker
```

In a third terminal, use the default fixture API port (`3110`, unless changed when running setup) and invoke just the lifecycle stage:

```powershell
$env:DOTENV_CONFIG_PATH = (Resolve-Path ".\tests\.env").Path
Invoke-RestMethod http://127.0.0.1:3110/ready
corepack pnpm test:full -- --profile smoke --stage e2e
```

The test automates fixture creation, raw-body mock payment signing, polling for a real offer from the worker, accepting, pickup, a moved location, an SSE snapshot, delivery, and final SQL invariants. Its focus is the supported order lifecycle; the optional support call in step 8 is a separate endpoint. The runner writes `tests/reports/<run-id>/summary.json` and `report.html`. Look for `F_LIFECYCLE` in the result: the overall report can remain `INCOMPLETE` and exit nonzero even if the lifecycle stage passes because its broader coverage gates are separate.

**Where to look if the walkthrough stalls:** `WAITING` with no offer suggests checking the worker, queue Redis, rider freshness, and rider capacity. `OFFERED` with an empty offers list can mean a different rider owns the offer or the SQL deadline has already passed. `409` on acceptance means re-read the rider's pending offers and the current order; this does not imply a second assignment succeeded. If HTTP succeeds but tracking doesn't update, compare the authoritative order read with the next SSE snapshot to distinguish durable state from event fanout.

## Where PostgreSQL and Redis are used

| Operation                                              | PostgreSQL (`pg`)                                                                             | Location Redis                                                            | Queue Redis                                    |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------- |
| Register/login/provision test actors                   | User/profile lookup and writes; password hash persisted                                       | —                                                                         | —                                              |
| Verify JWT or `GET /api/auth/me`                       | No per-request token lookup                                                                   | —                                                                         | —                                              |
| Create or read an order                                | Order, participant ownership, original idempotent response, history                           | —                                                                         | —                                              |
| Restaurant status, rider pickup/delivery, cancellation | Order and history; outbox; offer/capacity/payment changes where applicable                    | Tracking side effects happen later through the outbox                     | Worker handles any resulting jobs              |
| Accept payment webhook                                 | Lock order, deduplicate provider event, compare amount, record payment                        | —                                                                         | —                                              |
| Rider location ping                                    | **No SQL read or write**                                                                      | Actor quota, GEO point, freshness, latest location, Pub/Sub fanout        | —                                              |
| Find a dispatch candidate                              | Read restaurant location and current order; reserve capacity and insert offer transactionally | Find and recheck fresh nearby riders                                      | Consume dispatch job; schedule retry if needed |
| List or accept offers                                  | List pending offers or lock and update offer, rider, order, and outbox                        | Actor quota when enabled                                                  | No direct enqueue from these HTTP routes       |
| Publish and reconcile work                             | Claim outbox rows and find READY orders / expired offers                                      | Map riders to tracked orders and publish tracking events                  | Add dispatch, expiry, and maintenance jobs     |
| Watch an order over SSE                                | Snapshot: authorize viewer and read order, destination, and restaurant location when needed   | Latest rider point, freshness, rider-to-order cache, and Pub/Sub          | —                                              |
| Ask support                                            | Order/payment state, timestamps, offer and dispatch-attempt evidence                          | Assignment tracking facts and ETA; support reuses tracking snapshot logic | —                                              |
| `GET /ready`                                           | `SELECT 1`                                                                                    | `PING`                                                                    | Outside this endpoint's check                  |

`—` means the operation does not use that store directly. The location Redis is also a runtime dependency for the default rate limits on rider offer endpoints, even though the offer data itself comes from SQL.

### Location Redis key map

| Key or channel                     | Type                                                           | Written by                                                | Read by / lifecycle                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `riders:geo`                       | GEO index (backed by a sorted set)                             | Location update Lua script                                | `GEOSEARCH` ranks riders near a restaurant.                                                                                                              |
| `riders:last_seen`                 | Sorted set: rider ID → server receive time in milliseconds     | Same Lua script                                           | `ZMSCORE` filters search results; `ZSCORE` rechecks a candidate or evaluates tracking staleness.                                                         |
| `rider:location:<rider-id>`        | Hash: `lat`, `lng`, `received_at`, optional `speed`, `heading` | Same Lua script                                           | `HGETALL` loads the latest location for tracking/ETA. There is no per-ping SQL history or TTL on this hash.                                              |
| `tracking:rider-orders:<rider-id>` | Set of order IDs                                               | Assignment outbox publication and tracking snapshot reads | Ping handler uses `SMEMBERS` to fan out to orders without SQL. Writes refresh a 24-hour TTL on the set. Terminal outbox events remove the order from it. |
| `tracking:order:<order-id>`        | Pub/Sub channel                                                | Ping handler and tracking-related outbox events           | API tracking hub subscribes while local streams are open. A channel is not a persisted event log.                                                        |
| `ratelimit:<namespace>:<user-id>`  | Counter with expiry                                            | Atomic rate-limit Lua script                              | Namespaces `location`, `offers`, and `offer-accept` have separate windows. The key expires at the end of the window.                                     |

Both Redis services have append-only persistence in Compose. This can help retain state over a restart, but it doesn't change data ownership: PostgreSQL remains the authority for existence, payment, accepted assignment, and counters. Presence still expires logically based on the stored timestamp, and Pub/Sub messages are not replayable.

## PostgreSQL data model and transactions

```text
users ───┬── 0..1 restaurant profile
         ├── 0..1 rider profile
         └── 0..* customer orders

orders ──┬── restaurant_id   ──► restaurants
         ├── rider_id (nullable) ► riders
         ├── 0..* order_status_history
         ├── 0..* idempotency_keys (customer + key unique)
         ├── 0..1 payments ── one current payment record per order
         ├── 0..* payment_events ── provider event ID unique
         ├── 0..* dispatch_offers ── each references a rider
         ├── 0..* dispatch_attempts
         └── outbox_events ── logical aggregate link, not an order FK
```

| Table                  | What it records and what enforces correctness                                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                | A UUID, one of `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`, display name, and optional email/password hash. A partial unique index on `lower(email)` protects real email accounts; evaluation actors can have no email.             |
| `restaurants`          | One profile per backing user, name, latitude/longitude. These coordinates are the dispatch search origin and the pickup point in ETA.                                                                                              |
| `riders`               | One profile per backing user, positive `capacity`, nonnegative `reserved_slots` and `active_orders`. A check constraint requires their sum to be at most capacity. Live presence and GPS are in Redis.                             |
| `orders`               | Customer user ID, restaurant profile ID, optional rider profile ID, delivery coordinates, `total_minor`, three status fields, and lifecycle timestamps. Foreign keys tie the order to real actors.                                 |
| `order_status_history` | Creation and actual fulfillment transitions, actor, and timestamp. Repeating a status that is already current does not add another transition.                                                                                     |
| `idempotency_keys`     | Unique `(customer_id, idempotency_key)`, canonical request hash, order ID, and original HTTP status/body. It preserves a response even as the order's current state evolves.                                                       |
| `payments`             | Unique `order_id`, integer `amount_minor`, and payment state. The signed success handler can create the row for a pending order; creating the order alone does not create a payment-provider session.                              |
| `payment_events`       | Unique provider event ID, event type, optional linked order, amount, raw-payload hash, and processing outcome. Signed events with a business rejection can be recorded as `REJECTED`; the secret and raw signature are not stored. |
| `dispatch_offers`      | Offer/order/rider IDs, attempt number, `expires_at`, state, and resolution time. Separate partial unique indexes allow at most one `PENDING` and one `ACCEPTED` offer per order. Expired/cancelled historical rows can remain.     |
| `dispatch_attempts`    | Search radius, attempted rider when known, attempt number, time, and reason such as `RIDER_AT_CAPACITY` or `NO_FRESH_CANDIDATE`. Support aggregates these records to explain delays.                                               |
| `outbox_events`        | Event UUID, aggregate type/ID, JSON payload, due time, publication time, lease, attempt count, and last error. An unpublished row represents side effects still to deliver.                                                        |
| `schema_migrations`    | Applied migration file, checksum, and time. Created by the migration runner.                                                                                                                                                       |

Important indexes serve orders by customer/restaurant/rider, READY orders without an assignment, pending offers by rider and expiry, expiring offers, payment events, and due unpublished outbox rows. Status and coordinate checks constrain stored values. The service enforces **which prior state and actor can transition to which new state**; a SQL enum-like `CHECK` on allowed values alone cannot enforce that rule.

### Transaction pattern

1. Check out a `pg` client from the process's pool. Begin a transaction, and send every query in the transaction through that client.
2. Acquire only the rows needed. When order, offer, and rider rows are involved, lock in **order → offer(s) → rider(s)** order; lock multiple rider IDs in sorted order. Dispatch creation has no existing offer to lock, so it checks for one while holding the order lock, then updates the rider.
3. Change related state, counters, audit rows, and outbox rows together; commit them together. On an error, roll back; release the client in `finally`.
4. Keep Redis lookups, queue calls, Pub/Sub, and provider calls outside the database lock scope. The main order, payment, and dispatch mutation paths retry up to three transactions for transient PostgreSQL serialization failures (`40001`) or deadlocks (`40P01`). Business conflicts are returned rather than retried as transient errors.

`SELECT ... FOR UPDATE` serializes competing changes to one order. A conditional `UPDATE` on the rider serializes competing claims on the last slot even when the orders are different. The schema's partial unique indexes and capacity checks are a second line of enforcement. This is why scaling from one worker to multiple workers changes throughput and contention but does not require a Redis lock for assignment.

### Migrations

[`src/db/migrations/0001_initial_schema.sql`](../src/db/migrations/0001_initial_schema.sql) creates the core schema and indexes. [`0002_dispatch_attempts.sql`](../src/db/migrations/0002_dispatch_attempts.sql) adds dispatch evidence. The [runner](../src/db/migrate.ts) reads versioned files in order, holds a PostgreSQL session advisory lock so two migration runners cannot apply them concurrently, and commits each migration with its ledger row. Reruns skip matching applied files and reject modified or missing applied files. Build output includes the same SQL files in `dist/db/migrations/`; migrations are applied forward, not inferred by an ORM at app startup.

## HTTP, authentication, and API surface

```text
HTTP request
  → request ID + structured request logger
  → JSON parser (256 KB limit; capture raw bytes for payment webhook)
  → feature router
  → token / role guard where required
  → Zod input validation and resource ownership checks
  → domain service and data access
  → response or centralized HTTP error handler
```

The exact order of validation, ownership checks, and rate limiting depends on the route. For example, rider endpoints authenticate a rider and enforce their configured quota before the handler validates its inputs. [`src/api/app.ts`](../src/api/app.ts) is an app factory: tests can supply stand-ins for its pool and Redis. [`src/api/server.ts`](../src/api/server.ts) owns the listener and signal handling.

### Roles and identities

- Public registration accepts `email`, `password`, and `display_name` and creates a `CUSTOMER`. The service assigns the role and uses bcrypt with a cost of 12. Login checks the password and issues an HS256 JWT. Issued tokens have a one-hour expiry; verification checks algorithm, issuer, audience, and token validity.
- `sub` is the backing **user ID**. A rider's route ID is their **rider profile ID**, and `restaurant_id` in order creation is a **restaurant profile ID**. Rider/restaurant tokens can include those profile IDs as signed claims. The rider location route compares the path with the signed rider claim and does not read SQL to authenticate the ping.
- Customer owners, the owning restaurant, the currently assigned rider, and admins can read an order, subscribe to it, or ask support. Actual state changes have narrower actor rules, shown [below](#order-and-payment-workflow). A rider with an offer is not yet the assigned rider.
- `POST /api/eval/actors` is a flag-gated fixture interface. It creates real role/profile rows in one transaction, puts restaurants near the supplied point, and returns signed tokens directly. Bounds are 0–100 riders, 0–50 restaurants, 0–100 customers, and rider capacity 1–10. Rider profiles become online by sending pings. The hook is off by default; `NODE_ENV=production` rejects a configuration that enables it.

### Endpoint inventory

| Method and path                               | Caller                            | Contract in use                                                                                                                                            |
| --------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                                 | Public                            | Liveness: `200 {"status":"ok"}` with no dependency probe.                                                                                                  |
| `GET /ready`                                  | Public                            | PostgreSQL plus location Redis probe: `200` ready, otherwise `503`.                                                                                        |
| `GET /docs`, `GET /docs/openapi.json`         | Public                            | Swagger UI and its OpenAPI 3.1 document.                                                                                                                   |
| `POST /api/auth/register`                     | Public                            | `201` with `id` and `token` for a new customer. Case-insensitive duplicate email conflicts.                                                                |
| `POST /api/auth/login`                        | Public                            | Checks `email`/`password`; returns `id`, `role`, `token` and profile claim fields when present.                                                            |
| `GET /api/auth/me`                            | Bearer JWT                        | Returns token-derived identity, role, and any applicable profile claims.                                                                                   |
| `POST /api/eval/actors`                       | Public only when flag is enabled  | `{riders, restaurants, customers, near:{lat,lng}, rider_capacity}` → `201 {riders:[{id,token,capacity}],restaurants:[{id,token}],customers:[{id,token}]}`. |
| `POST /api/orders`                            | Customer                          | `Idempotency-Key` plus `restaurant_id`, `delivery_location:{lat,lng}`, `total_minor` → `201` order.                                                        |
| `GET /api/orders/:id`                         | Authorized viewer                 | `200` current order with `id`, `status`, `total`, `payment_status`, `dispatch_status`, `created_at`, `updated_at`.                                         |
| `POST /api/orders/:id/status`                 | Caller allowed for the transition | `{status:"READY"}` or another supported target → `200` current order. Cancellation uses the same route.                                                    |
| `POST /api/payments/webhook`                  | Signed mock provider request      | `payment.succeeded` body and `X-Signature` → `200 {"received":true}` for successful processing.                                                            |
| `POST /api/riders/:id/location`               | Owning rider                      | `{lat,lng,speed?,heading?}` → `204` after the location write.                                                                                              |
| `GET /api/riders/:id/offers`                  | Owning rider                      | `200 {"offers":[{"offer_id":"…","order_id":"…"}]}` containing only that rider's unexpired pending offers.                                                  |
| `POST /api/riders/:id/offers/:offerId/accept` | Owning rider                      | `200 {offer_id,order_id,rider_id,dispatch_status:"ASSIGNED"}` on assignment.                                                                               |
| `GET /api/orders/:id/track`                   | Authorized viewer                 | `200 text/event-stream`; see [event semantics](#live-tracking-and-eta).                                                                                    |
| `POST /api/support/ask`                       | Authorized viewer                 | `{order_id,question}` → `200 {answer,order_id,status,delay_reason,eta_seconds}`.                                                                           |

The order, rider, and offer IDs are UUIDs. API JSON uses `snake_case`; timestamps are emitted as UTC ISO strings. Money is an integer in minor units, stored as `bigint` in SQL and constrained to the safe JavaScript integer range in the API. An amount of `1234` means 1,234 minor units; currency is not modeled, so the API doesn't call it dollars, rupees, or any other currency. Mandatory evaluator routes and fields come from the original brief. Other response and event details are the current implementation, with no external evaluator verification.

### Errors and request tracing

```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "Payment must succeed before restaurant acceptance",
    "request_id": "<request-id>"
  }
}
```

- `400`: malformed JSON, invalid input, or missing idempotency key. `413`: body too large.
- `401`: missing/invalid bearer token, invalid login, or invalid/stale webhook signature, as applicable. `403`: role or resource ownership failure.
- `404`: resource does not exist, or route is not registered. `409`: conflicts such as an illegal transition, changed idempotent request, duplicate payment event, amount mismatch, or expired offer.
- `429`: actor quota exceeded. `503`: an explicitly handled dependency or configuration problem. An unhandled infrastructure error goes through the generic `500` path; there is no blanket conversion of every database or Redis failure to `503`.
- `x-request-id` is accepted within a bounded format or generated and returned. Logs associate request/job IDs and relevant order/rider/offer IDs with outcomes, elapsed time, and errors. Logging redacts credential/signature/body/location fields where configured; successful high-frequency pings are sampled at debug level.

## Order and payment workflow

`status`, `payment_status`, and `dispatch_status` answer different questions. An order can be `READY` while payment is `SUCCEEDED` and dispatch is `WAITING`, `OFFERED`, or `ASSIGNED`. Restaurant acceptance means **the kitchen accepts the order**. Rider acceptance means **a rider accepts the dispatch offer**. Only the first is an `ACCEPTED` fulfillment transition.

```text
PLACED ── paid + owning restaurant accepts ──► ACCEPTED
ACCEPTED ── owning restaurant marks ready ────► READY
READY ── assigned rider picks up ──────────────► PICKED_UP
PICKED_UP ── assigned rider delivers ────────────► DELIVERED

PLACED ── customer owner / owning restaurant / admin ─────┐
ACCEPTED or READY ── owning restaurant / admin ────────────┴─► CANCELLED
```

| Point in workflow                               | Fulfillment               | Payment                                                                               | Dispatch                                     |
| ----------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------- |
| Customer creates the order                      | `PLACED`                  | `PENDING`                                                                             | `NOT_READY`                                  |
| First valid success webhook                     | `PLACED`                  | `SUCCEEDED`                                                                           | `NOT_READY`                                  |
| Restaurant accepts                              | `ACCEPTED`                | `SUCCEEDED`                                                                           | `NOT_READY`                                  |
| Kitchen says food is ready                      | `READY`                   | `SUCCEEDED`                                                                           | `WAITING`                                    |
| Worker creates an offer                         | `READY`                   | `SUCCEEDED`                                                                           | `OFFERED`                                    |
| Offer expires before acceptance                 | `READY`                   | `SUCCEEDED`                                                                           | `WAITING`                                    |
| Rider accepts the replacement or original offer | `READY`                   | `SUCCEEDED`                                                                           | `ASSIGNED`                                   |
| Rider picks up / delivers                       | `PICKED_UP` / `DELIVERED` | `SUCCEEDED`                                                                           | `ASSIGNED` (assignment retained for history) |
| Permitted cancellation branch                   | `CANCELLED`               | `REFUND_PENDING` if already paid; otherwise normally `PENDING` until any late payment | `CANCELLED`                                  |

The database allows some additional values for future flows, such as `FAILED`/`REFUNDED` for payment, `EXHAUSTED` for dispatch, and `DECLINED` for offers. The standard processing paths above don't implement a refund processor, dispatch exhaustion, or a rider decline endpoint.

### 1. Creating the order exactly once for a request key

The customer submits:

```http
POST /api/orders
Authorization: Bearer <customer-token>
Idempotency-Key: <one-key-for-this-create-attempt>
Content-Type: application/json

{"restaurant_id":"<restaurant-uuid>","delivery_location":{"lat":37.77,"lng":-122.42},"total_minor":1234}
```

[`OrdersService.createOrder`](../src/features/orders/service.ts) hashes the validated canonical fields in a fixed order (the restaurant UUID is normalized for the hash). It locks the referenced restaurant against deletion, writes the tentative order and history, and tries to insert the unique customer/key row with the original `201` response. All of this is one transaction. If a competing request already won the key, the losing transaction rolls back the tentative writes and looks up the winner with the same checked-out client. Matching input returns the stored response; different input returns `409 IDEMPOTENCY_CONFLICT`. A replay can therefore return the original `PLACED` response after the actual order has reached `READY`; `GET /api/orders/:id` returns the current state.

### 2. Recording payment

```text
Mock sender → POST /api/payments/webhook
            → verify timestamp and HMAC on exact body bytes
            → validate payment.succeeded payload
            → lock order / insert unique provider event
            → check amount + payment state
            → commit payment, order payment_status, event outcome
```

The body is `{"id":"<provider-event-id>","type":"payment.succeeded","data":{"order_id":"<order-uuid>","amount":1234}}`. Authentication is the `X-Signature` header (`t=<unix seconds>,v1=<hex digest>`), using HMAC-SHA256 over the timestamp, a period, and the **exact raw body bytes**. JSON parsed and serialized again can have different bytes; the API captures the original body from Express. The server compares the signature in constant time and enforces a configurable clock tolerance (300 seconds by default).

After authentication and input validation, [payment processing](../src/features/payments/service.ts) locks the order first and inserts the unique provider event ID. The amount must equal the stored order total, and the order's payment state and any existing payment row must still allow success. A valid event commits the payment and its audit outcome together. A signed event with a bad amount, missing order, or incompatible state can consume its event ID and record `REJECTED`; failed signature checks do not write event rows. A repeated provider event ID returns `409 WEBHOOK_REPLAY`, even if its bytes are identical. This is idempotency of the **side effect**, with deliberately different HTTP semantics from order-create replay.

This is a **signed mock-provider notification**. There is no external checkout, charge initiation, catalog-based price calculation, settlement, or refund execution. A payment for an already-cancelled order records `REFUND_PENDING`. Cancelling an already-paid order sets the same state. The cancelled order remains cancelled.

### 3. From paid to ready to delivered

1. The owning restaurant posts `{"status":"ACCEPTED"}`. If payment has not succeeded, the transition fails with `409 PAYMENT_REQUIRED`. Success changes fulfillment, not the payment.
2. The restaurant posts `{"status":"READY"}`. One transaction records the new status, `ready_at`, history, `dispatch_status=WAITING`, and both `ORDER_READY` and `ORDER_STATUS_CHANGED` outbox rows.
3. The worker asynchronously creates an offer. The rider polls their offers endpoint and accepts before expiry. There is no offer push endpoint in the current API.
4. The assigned rider posts `{"status":"PICKED_UP"}`, then `{"status":"DELIVERED"}`. Delivery releases one active slot transactionally. Assignment stays on the delivered order for order reads and history.
5. Status changes are announced to tracking through the outbox. A request that repeats the current status after passing order access checks returns the current state and does not reapply side effects.

## Workers, queues, and the transactional outbox

The [worker entrypoint](../src/worker/main.ts) connects runtime clients, creates queues and queue-event listeners, starts the dispatch and expiry consumers, and starts outbox publication and reconciliation. Both loops run at startup before the repeating timers and guard against overlapping runs **within that process**. Multiple processes coordinate outbox claims in PostgreSQL.

### Queues and event routing

| BullMQ queue   | Jobs and source                                                                                                         | Who executes them?                                                                                                                                                                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatch`     | `dispatch-order` from `ORDER_READY`, `OFFER_EXPIRED`, scheduled candidate retries, or recovery of READY/unassigned rows | `DispatchService.dispatch`: recheck eligibility, find fresh candidates, reserve and create an offer.                                                                               |
| `offer-expiry` | `expire-offer` from `OFFER_CREATED`, an early expiry job's reschedule, or recovery of expired pending rows              | `OfferExpiryService.expire`: check SQL deadline, release reservation, and reopen dispatch.                                                                                         |
| `maintenance`  | `tracking-notification` from `ORDER_ASSIGNED` and `ORDER_STATUS_CHANGED`                                                | **No consumer is registered in this entrypoint.** The outbox publisher itself updates the tracking cache and publishes to location Redis; SSE does not wait for a maintenance job. |

Dispatch jobs carry `order_id`, `event_id`, `reason`, and `attempt`. Reasons are `ORDER_READY`, `RETRY`, and `RECONCILIATION`. Expiry jobs carry `offer_id`, `order_id`, and the persisted `expires_at`, plus retry/event metadata as applicable. The [queue defaults](../src/infra/queues.ts) use five attempts, exponential backoff starting at 1 second, completed-job retention up to seven days / 100,000 records per queue, and retained failed jobs. These are BullMQ retries for a failing job; a successful job that found no eligible rider schedules a **separate delayed business retry**.

| Durable event          | Committed with                                        | Publication                                                                                                                            |
| ---------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ORDER_READY`          | Restaurant's `READY` transition                       | Immediate dispatch job.                                                                                                                |
| `OFFER_CREATED`        | Reservation, pending offer, and `OFFERED` transition  | Delayed expiry job, using the persisted offer deadline to calculate delay.                                                             |
| `ORDER_ASSIGNED`       | Acceptance, rider counters, and assignment            | Add order to rider tracking set, publish assignment notification over Pub/Sub, enqueue maintenance record.                             |
| `ORDER_STATUS_CHANGED` | Actual fulfillment transition                         | Publish `order.status`; remove the tracking-set entry on delivery or cancellation when the rider is known; enqueue maintenance record. |
| `OFFER_EXPIRED`        | Expiry, released reservation, and return to `WAITING` | Dispatch retry for the same order.                                                                                                     |

### Outbox publishing and recovery

```text
Business transaction                 Publisher                  Redis / worker
────────────────────                 ─────────                  ──────────────
UPDATE order / offer    ┐
INSERT outbox row       ├─ COMMIT
                        ┘                │
                                  claim up to 50 due rows
                                  SKIP LOCKED, lease 60 s
                                  commit and release locks
                                         │
                                  publish / enqueue ──────────► run job
                                         │
                                  set published_at in SQL

                       If publish fails: clear lease and retry.
                       If publisher dies: lease eventually expires.
```

The [publisher](../src/infra/outbox.ts) polls every second. It claims rows with `FOR UPDATE SKIP LOCKED`: concurrent publishers can take other available rows while a claim transaction is open. It commits the 60-second lease before calling Redis, then sets `published_at` only after publication succeeds. On a caught publication failure it clears the lease, stores an error code, and makes the event due again after one second.

- **Crash after SQL commit, before enqueue:** the unpublished row is durable. Restarting the worker or letting the lease expire allows another attempt.
- **Crash after enqueue, before setting `published_at`:** the publisher may enqueue again. The event UUID is the BullMQ job ID for outbox-produced jobs. A retained job with that ID deduplicates insertion, but a removed job or lost queue data cannot provide that protection. A repeated Pub/Sub publish can also reach viewers more than once.
- **Queue job runs again:** dispatch rechecks the order/offer and expiry rechecks pending state, so a duplicate is safe. The design is **at-least-once delivery with idempotent business effects**, not globally exactly-once messaging.
- **Queue job disappeared after the event was marked published:** every 30 seconds reconciliation independently scans up to 500 READY orders without a rider and up to 500 overdue pending offers, ordered by their respective timestamps. It enqueues work with a per-entity, 30-second-bucket job ID. A READY order that still has a pending offer can appear in that scan; the reservation transaction checks for an existing pending offer before creating another. Reconciliation repairs scheduling from durable facts, not arbitrary counters or a lost history of GPS/Pub/Sub messages.

### Concurrency and clocks

`DISPATCH_WORKER_CONCURRENCY` and `OFFER_EXPIRY_WORKER_CONCURRENCY` default to `1` each, with accepted values `1`–`50`. These numbers are **jobs in flight on that consumer in one process**, not OS threads or process counts. Multiple worker processes can share the queues. More consumers increase potential throughput and also increase the demand on PG connections, row locks, Redis, and logs.

The publisher uses the persisted `expires_at` minus application `Date.now()` to schedule a BullMQ delay. Redis/BullMQ scheduling is a timer, not the business authority. The expiry and acceptance services use PostgreSQL's current clock for the final test so a job arriving early or late cannot redefine the offer window. In a full queue-store outage, recovery needs Redis to become reachable again and a worker to process the durable work.

## Rider GPS, Redis GEO, and nearest-rider search

### From a GPS request to Redis

The rider posts `{"lat":37.77,"lng":-122.42,"speed":14,"heading":90}`. `speed` and `heading` are optional. Input validates finite numeric coordinates, speed in `[0, 100]`, and heading in `[0, 360)`. The HTTP inputs permit latitude from −90 to +90 and longitude from −180 to +180; Redis GEO itself has a narrower latitude range (about ±85.05°). Ordinary city coordinates are in range. A write Redis rejects goes through the location-store failure path.

```text
Bearer token with rider profile ID → ownership, quota, validation
                 │
                 ▼
          One Lua location update
                ├─ TIME: server receive timestamp, in milliseconds
                ├─ GEOADD riders:geo         (longitude, latitude, rider ID)
                ├─ ZADD riders:last_seen     (receive time, rider ID)
                └─ HSET rider:location:...   (coordinate fields and receive time)
                 │
                 ▼
      Best-effort Pub/Sub for cached active-order IDs → HTTP 204
```

The Lua script makes the GEO position, presence score, and latest-location hash one atomic update relative to other Redis commands. It also clears optional speed/heading fields when the next ping omits them. The timestamp is when the server accepted the sample, not a client device timestamp. The app keeps the latest accepted reading, not a track history or a client sample sequence. The Redis script is the location consistency boundary; fanout is a later step. If the location write fails, the request fails (`503`). If publishing fails **after** a successful write, the API logs the fanout failure and can still return `204`; snapshots can read the stored location.

A normal five-second cadence yields `rider count / 5` pings per second: 100 riders produce about 20 pings/s before extra requests or retries. The no-SQL path avoids adding that write rate to the same database that is serializing order and capacity changes. Each ping can still issue quota, write, and fanout operations against Redis.

### Presence and candidate ranking

1. The dispatch job reads the READY order and the restaurant's coordinates from SQL. The search center is **pickup**, not the customer's delivery destination.
2. It searches **2 km, then 5 km, then 10 km**. In each radius, Redis `GEOSEARCH` uses `FROMLONLAT <lng> <lat> BYRADIUS <radius> km ASC COUNT <n> WITHDIST WITHCOORD`. Redis takes **longitude first** for GEO commands even though the JSON uses named `lat`/`lng` fields. `ASC` ranks by spatial distance; `WITHDIST` returns distance in the requested unit (km).
3. The search gets the listed riders' last-seen scores in a batch with `ZMSCORE`. A candidate is fresh if its score is **strictly newer** than Redis server time minus 60 seconds. Close but stale riders can fill the initial result limit, so the query starts with up to 16 results and doubles the count when more results may exist, bounded at 5,000. The worker avoids reexamining a rider already seen at a smaller radius.
4. Immediately before a candidate's SQL reservation, the worker rechecks freshness with Redis `TIME` and `ZSCORE`. SQL then decides whether the rider exists, was recently timed out for that order, and has capacity. This is the nearest eligible rider found by the search at that time, not a promise of optimal city-wide routing or permanently fresh presence.

The sorted set answers **when was this rider last seen**; the GEO index answers **who is near this point**; the hash provides the **latest readable coordinates** for SSE and ETA. Redis stores GEO coordinates as spatially encoded sorted-set scores; those scores are not themselves distances or timestamps. `GEOSEARCH` interprets the positions and returns distance from the actual search center. Staleness does not require removing the GEO entry. [`cleanupOfflineRiders`](../src/features/locations/service.ts) exists and is tested: its Lua script removes a bounded batch only if the last-seen time is still at/before the cutoff. The shipping worker **does not schedule that helper**. Stale riders are filtered at read time; stale keys are not automatically removed at 60 seconds.

### Rider rate limits

[`actorRateLimit`](../src/shared/http/rate-limit.ts) uses a Lua script with `INCR`, `PEXPIRE` on the first increment, and `PTTL`. The window starts with the first counted request for that actor/namespace and resets when the key expires. Defaults are 30 location requests per 60 seconds and 120 per 60 seconds for **each** offer namespace (`offers`, `offer-accept`). A five-second ping cadence is about 12 pings/minute. The response can include `RateLimit-Limit`, `RateLimit-Remaining`, and `RateLimit-Reset` (seconds remaining). Over-limit requests get `429`; if Redis can't enforce a configured limit, the route fails closed with `503`.

## Dispatch, capacity, and offer races

### The reservation transaction

```text
Read SQL order + restaurant ──► search & recheck Redis candidate
                                          │
                                          ▼
                             Start candidate SQL transaction
                             1. Lock order
                             2. Recheck READY, unassigned, no pending offer
                             3. Check recent expiry cooldown for this order/rider
                             4. Reserve rider slot with conditional UPDATE
                             5. Insert pending offer and DB-clock deadline
                             6. Set OFFERED, record attempt, write OFFER_CREATED
                                          │
                                      commit together
```

The essential reservation predicate in [`dispatch/repository.ts`](../src/features/dispatch/repository.ts) is:

```sql
UPDATE riders
   SET reserved_slots = reserved_slots + 1,
       updated_at = clock_timestamp()
 WHERE id = $1 AND reserved_slots + active_orders < capacity
 RETURNING id;
```

No returned row means the candidate was missing or had no slot when the update ran. Reserving at **offer creation** ensures every pending offer has capacity behind it. If offer insertion, order update, or the outbox write fails, the reservation is rolled back with it. `expires_at` is `clock_timestamp() + interval '30 seconds'` when SQL inserts the offer. `dispatch_attempts` records radius and evidence when the worker creates an offer, skips a candidate in cooldown, finds a full or missing rider, or finds no fresh candidate.

If nobody is eligible, the job schedules a business retry after 5 seconds, increasing by 1 second per retry to a 10-second cap. The order remains retryable. After an unanswered offer expires, the same rider is skipped **for that order** during a configurable 60-second default cooldown. They can still take other eligible orders. There is no permanent ban, surge policy, strict global FIFO guarantee, or route optimizer.

### Accept, expire, cancel, deliver

| Action                | Under lock                                                                                   | Counter delta                                             | Follow-up                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Create offer          | Order is READY, no assignment/pending offer; rider has space                                 | `reserved_slots + 1`                                      | Offer `PENDING`, dispatch `OFFERED`, schedule expiry.                                        |
| Accept on time        | Lock order → offer → rider; verify owner, pending state, and SQL clock still before deadline | `reserved_slots - 1`, `active_orders + 1`                 | Offer `ACCEPTED`, set order rider/`ASSIGNED`, publish assignment.                            |
| Repeat accepted offer | Existing accepted offer still matches the order's rider                                      | None                                                      | Return existing assignment.                                                                  |
| Expiry job too early  | Pending offer and SQL clock still before deadline                                            | None                                                      | Commit/release SQL locks, then delay again to persisted deadline.                            |
| Expiry job due        | Pending offer and SQL clock at/after deadline                                                | `reserved_slots - 1`                                      | Offer `EXPIRED`; unassigned READY order returns to `WAITING`; dispatch again.                |
| Cancel before pickup  | Lock order, existing pending/accepted offers, and riders; verify actor and state             | Release the pending reservation or active assignment once | Cancel relevant offers, clear order rider, set dispatch `CANCELLED`, handle payment state.   |
| Deliver               | Assigned rider moves `PICKED_UP` → `DELIVERED`; lock relevant rows                           | `active_orders - 1`                                       | Order retains rider assignment and dispatch state for history; slot is free for future work. |

The useful mental model is **free → reserved → active → free**. For a rider with capacity 2 and one active order, a new offer moves the counters from `(reserved=0, active=1)` to `(1,1)`. Its acceptance moves them to `(0,2)`: still two used slots. Expiry instead takes them back to `(0,1)`. In every branch the database constraint checks that the sum never exceeds capacity.

### What wins the races?

- **Same order, two workers:** one holds the order lock. The second rechecks after the first commits and sees the offer or assignment. Partial indexes independently reject a duplicate pending or accepted row.
- **Two orders, one remaining rider slot:** they lock different orders but contend on the same rider row. The second conditional update tests capacity against the committed counters and cannot claim the same slot.
- **Accept vs. expiry:** both operations lock the same order and offer before checking the rider and deadline. A pending offer's acceptance is rejected with `409` once the database clock reaches its expiry, even if no expiry job has run. If accepted first within the window, expiry sees a resolved offer and does nothing. An expired pending offer may occupy a reservation until the expiry path releases it.
- **Accept vs. cancellation:** cancellation can resolve the pending offer and release it first, or cancel the active assignment if acceptance committed first and the order is still cancellable. The same lock order prevents one operation from applying an outdated counter change.
- **Duplicate expiry or delivery:** the service returns without changing counters for a resolved offer or unchanged order status. Going offline after acceptance does not cause auto-reassignment; tracking reports stale presence instead.

The 100-rider, capacity-two setup has 200 simultaneous slots across **reservations plus active orders**, not a limit of 200 orders over the whole run. Deliveries and expiries free slots. Under a burst, some READY orders wait while other work finishes. Capacity two means independent jobs can be held by the same rider; it does not choose a combined pickup/drop-off route.

## Live tracking and ETA

### How events reach a customer

```text
Rider POST /location → latest GPS in Redis → get cached order IDs
                                              │
Order update → SQL outbox → worker ────────────┤
                                              ▼
                                   tracking:order:<order-id>
                                      Redis Pub/Sub channel
                                      ┌───────┴───────┐
                                      ▼               ▼
                                  API instance A   API instance B
                                  one subscriber   one subscriber
                                      │               │
                                     SSE             SSE
                                      ▼               ▼
                                   viewer A        viewer B

SQL order + Redis latest rider point ──► full snapshot and ETA on each API
```

`GET /api/orders/:id/track` requires the same bearer-token and order-view permissions as a normal order read. The route checks a tracking snapshot and establishes the Redis subscription **before committing SSE headers**. That lets setup failures use the normal HTTP error path. It subscribes before taking the full snapshot it will emit, so an update during setup can be buffered instead of silently lost in the read/subscribe gap. [`TrackingHub`](../src/features/tracking/hub.ts) lazily connects one duplicated Redis connection per API process, subscribes once per watched channel on that process, and fans each message out to local listeners.

| SSE event                                     | Actual producer and contents                                                                                                                                                                                                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracking.snapshot` (full)                    | The SSE route reads SQL plus Redis on connection and periodic reconciliation. Fields: `order_id`, `status`, `timestamp`, `rider_location` (`lat`, `lng`, `received_at` or `null`), `stale`, `eta_seconds`, `approximate: true`.    |
| `tracking.snapshot` (assignment notification) | Current outbox code also uses this name for the immediate assignment notification. It carries `order_id`, `rider_id`, `offer_id`, and `timestamp`, rather than a full state/ETA payload. The next full snapshot supplies the rest. |
| `order.status`                                | Worker publishes a fulfillment transition with `order_id`, `status`, `rider_id` where available, and a timestamp.                                                                                                                  |
| `rider.location`                              | Ping handler publishes `rider_id`, Redis-received timestamp, and `location:{lat,lng}`. The order ID is in the channel/stream context; this payload has no ETA field.                                                               |

An SSE stream uses `Content-Type: text/event-stream`, keep-alive, cache/proxy buffering hints, and a heartbeat comment every **15 seconds**. The route bounds buffered event frames at 32 when starting or waiting for a slow socket to drain. Full snapshots are refreshed every **30 seconds** while actively tracking. A terminal snapshot stops the reconciliation timer; disconnect clears the timers and unsubscribes the local listener. A client reconnect gets a new authorized snapshot. There is no stream event log or `Last-Event-ID` replay: intermediate live updates can be dropped or repeated, so use the full snapshot to recover the current view.

Example of a local stream request with an authorized token and a real order UUID:

```bash
curl -N "http://localhost:3000/api/orders/<order-uuid>/track" \
  -H "Authorization: Bearer <viewer-token>"
```

Use `curl.exe` on PowerShell if `curl` resolves to a different command. The API broadcasts location only through the rider-to-order cache, populated by assignment events and snapshot reads. SQL remains the snapshot authority for who is assigned. There is no SQL query per location push. The Redis subscriber setup ordering was fixed after a live smoke test exposed a failure when subscribing to a connection that had not connected yet.

### ETA formula

[`getTrackingSnapshot`](../src/features/tracking/service.ts) reads the latest rider coordinates plus last-seen score. The destination comes from the order in SQL; before pickup, the restaurant's coordinates come from SQL as well. Distance uses the **Haversine formula**, an estimate of the great-circle distance on a spherical Earth. Convert latitudes (`phi`) and longitude/latitude differences to radians:

```text
a = sin²(delta_phi / 2) + cos(phi1) × cos(phi2) × sin²(delta_longitude / 2)
distance_km = 2 × 6371 × atan2(sqrt(a), sqrt(1 - a))

Before pickup:
  base_km = distance(rider, restaurant) + distance(restaurant, customer)
  pickup_buffer_seconds = 300

After pickup:
  base_km = distance(rider, customer)
  pickup_buffer_seconds = 0

eta_seconds = max(0, round(
  (base_km × road_multiplier / average_speed_kph) × 3600
  + pickup_buffer_seconds
))
```

Defaults: `ETA_ROAD_MULTIPLIER=1.3` and `ETA_AVERAGE_SPEED_KPH=25`. Dividing kilometers by km/h gives hours; `× 3600` converts to seconds. The road multiplier is a rough correction for roads being less direct than a straight line. If a restaurant point is missing during a pre-pickup snapshot, the implementation falls back to rider-to-customer distance plus the pickup buffer.

**Worked example:** before pickup the rider is 2 km from the restaurant, and the restaurant is 3 km from the customer. The base is 5 km, adjusted to 6.5 km. At 25 km/h, travel is 936 seconds; the 300-second pickup buffer gives **1,236 seconds (20m 36s)**. After pickup, if the rider is 3 km from the customer, the adjusted distance is 3.9 km and the ETA rounds to **562 seconds (9m 22s)**. This is a remaining duration at snapshot time. The GPS payload's optional speed and heading are stored but are not inputs to this ETA; the formula does not model traffic, actual roads, restaurant queues, weather, or other orders the rider carries.

| Tracking condition                           | What viewers receive                                                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| No assigned rider                            | `rider_location: null`, `stale: true`, `eta_seconds: null`.                                                                                       |
| Fresh rider prior to pickup                  | Rider/restaurant/customer estimate with pickup buffer.                                                                                            |
| Fresh rider since pickup                     | Rider-to-customer estimate, no pickup buffer.                                                                                                     |
| Missing or stale GPS (60 seconds of silence) | `stale: true`, `eta_seconds: null` for an active order. A cached point can still be present and is labelled stale. The assignment remains in SQL. |
| `DELIVERED`                                  | `eta_seconds: 0`, even if GPS is stale.                                                                                                           |
| `CANCELLED`                                  | Assignment cleared; there is no active delivery ETA.                                                                                              |

**When does ETA update?** GPS events are intended to arrive about every five seconds while the rider is online. The server recalculates ETA on full snapshots, including on reconnect and about every 30 seconds for active streams. A location message moves the marker but is not a new ETA calculation. Support also calculates a snapshot when it needs tracking facts.

## Grounded AI support

Use `POST /api/support/ask` with `{"order_id":"<order-uuid>","question":"Why is my order late?"}`. The question is trimmed and must contain 1–1,000 characters. The response includes `answer`, `order_id`, `status`, `delay_reason`, and `eta_seconds`.

```text
Authenticated ask
     │
     ├─► authorize order and read SQL order / dispatch evidence
     ├─► read location Redis if assigned; compute tracking snapshot
     └─► classify delay in application code
                   │
                   ├─► optional NIM consult ↔ allowlisted, authorized fact tools
                   │
                   └─► return server-rendered facts and ETA
```

[`SupportService`](../src/features/support/service.ts) reads the facts and classifies the delay **before** consulting the provider. The [NIM adapter](../src/features/support/nim-provider.ts) can send the question and requested order ID and execute native function calls. It has an 8-second timeout **per external request**, at most four provider turns, and at most four executed tool calls. The first turn requires tool use. All tools are restricted to the same order and the authenticated actor; each rechecks order permissions.

| Tool                   | Evidence                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `get_order_details`    | Recorded fulfillment, payment, and dispatch state; relevant SQL timestamps; whether a rider is assigned. |
| `get_rider_tracking`   | Staleness, approximate ETA, and whether a location is available. Tool output omits precise coordinates.  |
| `get_dispatch_details` | Dispatch status, counts of attempt reasons and offer states, and latest accepted-offer assignment time.  |
| `classify_delay`       | Application rules run against the same authorized records.                                               |

These tools cannot modify orders, change assignments, query arbitrary SQL, or switch to an order ID requested by the model. Tracking reads can refresh the internal Redis fanout cache, but do not change business records. Model prose is discarded: `renderFactualAnswer` uses verified server-side facts and the deterministic classification. The same response path works with no provider credentials or if the provider fails. Required SQL/Redis reads still need to succeed; the provider fallback cannot invent unavailable source data.

### Delay classification

| Code                   | What establishes it                                                                                                                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAYMENT_PENDING`      | Payment has not succeeded. This check takes precedence in the classification logic.                                                                                                                      |
| `RESTAURANT_DELAY`     | A paid order has waited in `PLACED` or `ACCEPTED` beyond the configured restaurant-stage threshold (900s by default). The timer uses creation or acceptance time, respectively.                          |
| `NO_RIDER_AVAILABLE`   | Order is READY and unassigned, with an exhausted dispatch state or evidence of no fresh rider/full capacity and a wait beyond the no-rider threshold (120s by default).                                  |
| `RIDER_OFFLINE`        | Assigned rider has a recorded location, but tracking marks it stale.                                                                                                                                     |
| `RIDER_NOT_RESPONDING` | Assigned rider is stale with no location record after the configured response threshold (120s by default).                                                                                               |
| `DELIVERY_DELAY`       | Pickup has lasted beyond the configured threshold (1,800s by default), if an earlier rule has not already explained the delay.                                                                           |
| `ON_SCHEDULE`          | Evidence fits the within-threshold restaurant or dispatch path, a fresh tracked rider, or an already delivered order. This is a rules-based classification, not a guarantee of a promised delivery time. |
| `UNKNOWN`              | Available facts do not establish a more specific result. A cancelled order can take this path if the earlier payment rule did not match.                                                                 |

The text template handles terminal orders explicitly. A stale rider can explain why ETA is missing, while an unassigned READY order can be explained from the recorded dispatch attempts. Support uses the same data model as tracking and operations rather than maintaining a parallel order state in the model.

## Configuration, startup, and deployment

[`src/config/env.ts`](../src/config/env.ts) validates configuration using Zod. Use [`.env.example`](../.env.example) or [`.env.production.example`](../.env.production.example) as a template; credential values are supplied by the environment. The important settings are:

| Area             | Variables and relevant defaults                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime and HTTP | `NODE_ENV` is `development` by default; `HOST=0.0.0.0`, `PORT=3000`, `LOG_LEVEL=info`.                                                                                                                                                                  |
| Data connections | `DATABASE_URL`, `REDIS_LOCATION_URL`, `REDIS_QUEUE_URL`. Local Compose exposes PostgreSQL on `127.0.0.1:5432`, location Redis on `127.0.0.1:6379`, and queue Redis on `127.0.0.1:6380`. The Redis services both listen on 6379 inside their containers. |
| Auth/evaluation  | `JWT_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE`; `ENABLE_EVAL_ENDPOINTS=false` by default. Production rejects the local JWT default and any enabled evaluator hook.                                                                                          |
| Payments         | `PAYMENT_WEBHOOK_SECRET`, `PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300`. A production configuration must supply a webhook secret.                                                                                                                             |
| Dispatch         | `DISPATCH_RIDER_COOLDOWN_SECONDS=60` (`0` disables it); `DISPATCH_WORKER_CONCURRENCY=1`; `OFFER_EXPIRY_WORKER_CONCURRENCY=1`. Search radii, offer duration, and retry range are implementation constants.                                               |
| Rate limits      | `RATE_LIMIT_ENABLED=true`, `RATE_LIMIT_WINDOW_SECONDS=60`, `RATE_LIMIT_LOCATION_REQUESTS=30`, `RATE_LIMIT_ACTOR_REQUESTS=120` for each offer namespace.                                                                                                 |
| ETA              | `ETA_ROAD_MULTIPLIER=1.3`, `ETA_AVERAGE_SPEED_KPH=25`; the pickup buffer is 300s in code.                                                                                                                                                               |
| Support          | `LLM_PROVIDER=nvidia-nim`, `NVIDIA_NIM_MODEL` configurable (default `qwen/qwen4-35b-a3b`), optional `NVIDIA_API_KEY`, and the `SUPPORT_*_SECONDS` thresholds described above.                                                                           |

### Local developer workflow

1. Install Node.js 22 or newer and use the pinned pnpm version through Corepack. Run `corepack pnpm install`.
2. Start PostgreSQL and the two Redis services with `docker compose up -d` using [`docker-compose.yml`](../docker-compose.yml). This Compose file starts dependencies; the host runs API and worker separately.
3. Set local configuration using `.env.example` as the template. For the simulator on an isolated instance, enable the actor hook and configure the same mock webhook secret for both API and simulator.
4. Run `corepack pnpm db:migrate` before serving requests.
5. Run `corepack pnpm dev:api` and `corepack pnpm dev:worker` in separate terminals. Use `/health`, `/ready`, and `/docs` at `http://localhost:3000`. A healthy API is not proof that the worker is consuming; a READY order that gets an offer exercises both.

`corepack pnpm build` compiles TypeScript and copies SQL into `dist/`. `start:api`, `start:worker`, and `db:migrate:production` run the compiled entrypoints. The process factory creates a PG pool and separate ioredis clients; it explicitly connects to both Redis services before the API starts listening. PostgreSQL is probed by `/ready` and used through the pool. The API handles shutdown signals by closing the HTTP listener and dependencies; the worker clears timers, closes both consumers and queue listeners, then closes the data clients. An open SSE connection is a long-running request during API shutdown.

### Compose on a VM

```text
                  VM / Docker Compose network
┌──────────────────────────────────────────────────────────────┐
│ Client → Caddy :80 → API :3000             Worker           │
│                       │                       │               │
│                       └──── shared dependencies ─────────────┤
│                                 │                            │
│              PostgreSQL    Location Redis    Queue Redis    │
│                 ▲                                            │
│           one-shot migrate (must finish before API/worker)    │
└──────────────────────────────────────────────────────────────┘
```

[`Dockerfile`](../Dockerfile) builds TypeScript, installs production dependencies, and copies the compiled app and SQL into a Node 22 Alpine runtime running as an unprivileged `node` user. [`compose.production.yml`](../compose.production.yml) runs API, worker, and migration commands from that same image. It waits for PostgreSQL before migrations, and for successful migrations plus healthy Redis services before starting API and worker. Caddy waits for the API's readiness health check. DB and Redis services have persistent volumes and no published host ports.

[`Caddyfile`](../Caddyfile) reverse-proxies the API and publishes HTTP on port 80. The static-IP Lightsail path uses **plain HTTP with no DNS or TLS configured**; it is a test deployment configuration rather than a verified public production endpoint. [`scripts/deploy-lightsail.sh`](../scripts/deploy-lightsail.sh) bootstraps a VM and checks local ingress; [`DEPLOYMENT_LIGHTSAIL.md`](DEPLOYMENT_LIGHTSAIL.md) documents the steps and backup considerations. Local ingress health doesn't establish outside reachability or worker throughput. A single VM also has one host failure domain; persistent Docker volumes are not off-host backups.

## Testing and measured results

### What the tests exercise

| Level                        | Entry points                                                                                      | Evidence                                                                                                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Static checks and fast tests | `corepack pnpm typecheck`, `lint`, `format:check`, `test`; `test/api/` and selected `test/` files | Environment validation, middleware, error format, route wiring, rate-limit paths, provider adapter, and utility behavior. Supertest can exercise the app without deploying it.                                                                         |
| PostgreSQL/Redis integration | `test/integration/`, with `TEST_DATABASE_URL` and/or `TEST_REDIS_URL` as required                 | Migration serialization/integrity, real uniqueness and row locks, concurrent order creates, concurrent dispatch, capacity contention, duplicate acceptance, accept/expiry/cancel races, webhook replay, outbox recovery, Redis freshness and tracking. |
| Opt-in end-to-end lifecycle  | `corepack pnpm test:e2e`; [`tests/e2e/lifecycle.test.ts`](../tests/e2e/lifecycle.test.ts)         | Actual HTTP from fixture actors through signed mock payment, READY, worker-created offer, accept, pickup, SSE snapshot, delivery, and final read. Requires a running disposable local target.                                                          |
| Simulator                    | `corepack pnpm simulate`; [`scripts/simulate.ts`](../scripts/simulate.ts)                         | Moving riders, HTTP order/offer workflow, configurable offline/no-response behavior, throughput, latency percentiles, and a run-scoped read-only SQL audit. Defaults: 100 riders, 200 orders, capacity 2, 5-second pings.                              |
| k6 endpoint checks           | `corepack pnpm load:location`, `corepack pnpm load:dispatch`                                      | Independent location-ingestion and offer-polling workloads.                                                                                                                                                                                            |
| Unified smoke/load harness   | `corepack pnpm test:full -- --profile smoke`; [`tests/run.ts`](../tests/run.ts)                   | Preflight, opt-in lifecycle, database-backed race tests, bounded k6 role traffic, SQL checks, and HTML/JSON/CSV reports. `test:report` rebuilds a report from saved inputs without new traffic.                                                        |

The database-backed race tests are important because an HTTP `200` alone can't prove counters or assignments are correct. Examples include 100 concurrent identical order creates yielding one order, 20 dispatch jobs racing for one order, 100 orders contending for one capacity-two rider, and 50 duplicate offer accepts. Tests inspect durable rows and counters. Tracking coverage includes a test with two HTTP server instances receiving the same Redis Pub/Sub event, plus reconnect/snapshot behavior. Support/provider tests can use controlled dependencies; they are not live NIM availability checks.

The test harness is intentionally local: it requires explicit acknowledgement, a loopback API, disposable `tomato_test_*` PostgreSQL targets, and a read-only role for the post-run audit. A separate fixture DB is used for the concurrency stage. Stress and full-day profiles are disallowed, and larger supported profiles need explicit authorization. Its SQL audit checks acknowledged orders, duplicate accepted offers, capacity and counter consistency, order/offer agreement, and payment totals/status. See [`tests/README.md`](../tests/README.md) and [`tests/API_COVERAGE.md`](../tests/API_COVERAGE.md) for the prerequisites and coverage matrix.

### Interpreting the numbers

[`PHASE13_RESULTS.md`](PHASE13_RESULTS.md) records these local runs:

| Scenario                                                               | Recorded result                                                                                                            | What it does and does not show                                                                                                                                  |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 100 riders, 300 orders, capacity 2                                     | 300 delivered in 73s, 4,643 HTTP requests, zero HTTP errors, zero duplicate accepted assignments, zero capacity violations | Cleared one simulated local burst within 120s. It does not show sustained daily volume or production availability.                                              |
| Same 300-order run                                                     | HTTP p95 118ms; READY-to-first-offer p50 25.719s, p95 51.122s, p99 53.051s                                                 | HTTP response speed and time waiting for dispatch are different metrics. Capacity saturation and queued/retried work can leave an order READY for many seconds. |
| 20 riders / 20 orders with offline and nonresponding riders configured | 20 delivered in 14s, READY-to-first-offer p95 1.514s, no duplicate assignments or capacity violations                      | Smaller workload evidence, not the same contention profile as the 300-order burst.                                                                              |
| k6 location ingestion, 100 VUs for two minutes                         | 2,400 pings, 0 failed checks, p95 35.19ms                                                                                  | Location ingestion on the local setup.                                                                                                                          |
| k6 offers polling, 100 VUs for two minutes                             | 12,000 checks, 0 failed checks, p95 11.43ms                                                                                | Offers listing under polling; it is not a full order dispatch benchmark.                                                                                        |

A separate disposable local smoke run recorded passing lifecycle, concurrency, k6, and SQL audit stages. Its overall report stayed `INCOMPLETE` because coverage limitations remained, including no SSE load scenario. The deployment phase recorded a Docker image build and Compose configuration validation; its service-backed test attempt was blocked by unavailable local PostgreSQL/Redis. These are historical results from [`PROGRESS.md`](PROGRESS.md) and [`tests/PROGRESS.md`](../tests/PROGRESS.md), rather than an external evaluator or production verification.

## Failure behavior and current limits

| Situation                                          | Observable behavior and recovery                                                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Worker stopped, API still healthy                  | SQL order status changes and outbox writes can still succeed. No new dispatch occurs until workers resume. `/ready` doesn't probe the worker or queue backlog.                                                                 |
| Queue Redis unavailable during publication         | Publisher can't mark the event published until its work succeeds. Leases/retries and reconciliation recover work once Redis and the worker are available. API startup itself expects queue Redis to connect.                   |
| Queue Redis loses its jobs                         | PostgreSQL still has order, offer, and outbox rows. Reconciliation can create replacement dispatch/expiry work. An earlier Pub/Sub message or GPS sample is not recovered from SQL.                                            |
| Location Redis unavailable                         | Pings fail when quota/write fails; default rate-limited offers requests also fail closed. Dispatch cannot infer rider presence. `/ready` fails, and tracking/support cannot derive a fresh ETA from unavailable location data. |
| PostgreSQL unavailable                             | Durable operations cannot commit and `/ready` fails. An already running location path can still handle pings if its Redis operations succeed. Pings do not create or change assignments.                                       |
| Fresh positions but no available slots             | Worker records candidate evidence where applicable and schedules retries. Pending reservations and active orders both consume capacity. No eligible rider is a valid business outcome, not a reason to bypass capacity.        |
| Rider goes offline after accepting                 | Assignment remains; presence gets stale and ETA becomes unavailable. There is no automatic reassignment or rescue workflow.                                                                                                    |
| SSE client disconnects, is slow, or misses Pub/Sub | Slow clients can lose buffered frames. Reconnect and full snapshots restore the latest state, without replaying all intermediate events.                                                                                       |
| Missing NIM key or provider timeout                | If required order/tracking data is available, the same deterministic support answer still returns.                                                                                                                             |

### Review points in the current source

- **Two active consumers, three queues:** `maintenance` records are queued without a consumer in `src/worker/main.ts`. Tracking is live via direct Pub/Sub. Unconsumed maintenance records can accumulate in queue Redis.
- **Logical presence expiry vs. retention:** dispatch excludes stale riders after 60 seconds even without deleting their keys. The atomic cleanup helper is not wired into the shipping worker's timers, so the GEO index and last-location keys can keep old riders.
- **Tracking event shape and terminal lifecycle:** assignment notifications and full snapshots share an event name but have different fields. Terminal outbox notifications remove rider/order mappings, yet a snapshot for a delivered order can refresh a mapping because delivery retains the rider ID. The SSE route stops periodic snapshots on terminal state; it does not automatically close the connection there. Terminal fanout is therefore not a hard cutoff in the current code.
- **Dispatch trade-offs:** candidate search is bounded (up to 10 km and 5,000 results per radius); fullness can change during a search; reconciliation handles bounded batches. There is no explicit starvation/fairness guarantee, route-aware batching, surge-aware matching, or automatic reassignment.
- **Business scope:** no frontend, catalog/menu, saved-address workflow, checkout sandbox, restaurant inbox/reject API, or actual provider refunds. `REFUND_PENDING` is stored state. Actor caps and the test harness bound supported local load profiles.
- **Operations scope:** no separate metrics/tracing stack, automatic database failover, or demonstrated public production capacity. Local integration and load evidence are distinct from deployment verification.

## Walkthrough questions and answers

**Q: What is the one-minute pitch?**  
Restaurants mark paid orders ready. PostgreSQL commits that transition and a dispatch event together. A worker searches Redis for nearby online riders, uses SQL to reserve a slot and create a 30-second offer, and records acceptance atomically. The customer sees progress through SSE, and support explains the order from those same facts.

**Q: Where exactly is assignment stored?**  
In `orders.rider_id` and `orders.dispatch_status`, with the accepted record in `dispatch_offers` and the rider counters in `riders`. The tracking set in Redis mirrors fanout interests; it is not assignment authority.

**Q: Why not wait for the rider search inside the READY HTTP request?**  
The request's business responsibility is to record the kitchen's transition. Dispatch can involve repeated searches, full riders, timeouts, and another offer. A worker can carry out those attempts asynchronously; the outbox makes their starting point durable.

**Q: What stops two workers from assigning one order or overfilling one rider?**  
An order row lock plus the pending/accepted unique indexes prevent conflicts on the same order. The capacity predicate on the rider's SQL update and the database check constraint prevent conflicts across different orders. The offer and its reservation commit together.

**Q: What if acceptance starts just before 30 seconds but blocks on a lock?**  
The service reads `clock_timestamp()` after locking the relevant rows. It accepts only if the check passes at that point. Browser/app time, the request start time, and whether the expiry timer has fired do not extend the deadline.

**Q: Why are there both `reserved_slots` and `active_orders`?**  
Pending offers need to hold a real slot. Accepting converts a reservation into an active order; expiry releases the reservation, while delivery releases the active slot. Keeping the counts separate lets all paths account for capacity without a “check now, reserve later” race.

**Q: What is the difference between Redis freshness and SQL capacity?**  
Freshness answers whether a ping was recently received; capacity answers whether the rider can be committed to another offer. Redis decides which riders to consider. PostgreSQL decides whether the reservation can commit.

**Q: How does nearest-rider search scale?**  
`GEOSEARCH` ranks candidates around the pickup coordinates without loading every rider into the application. Batched last-seen checks filter staleness, radii expand only as needed, and the candidate transactions use the rider/offer/order indexes. Bursts can still cost repeated searches and many full-candidate checks.

**Q: Why use a Lua script on locations?**  
Position, last-seen score, and latest location describe one reading. Atomic execution prevents another Redis command from interleaving halfway through those updates. The same principle protects the fixed-window rate-limit increments and expiries.

**Q: Why have a queue _and_ an outbox?**  
The queue is convenient for retries, delays, and competing consumers. The outbox records business obligations in the same durable SQL transaction as the state that triggered them. Either component alone would not give the same recoverability after a crash between SQL and Redis.

**Q: What does idempotent mean here?**  
Retrying the same order-create returns the original status/body. Replaying a payment event has no second side effect but returns `409`. Repeating an accepted offer while its assignment still matches returns the assignment. Duplicate worker work rechecks state before applying writes. These are distinct replay policies with one common requirement: no duplicate business action.

**Q: Does every location update recalculate ETA?**  
No. The ping path writes Redis and publishes a location event. ETA is calculated by server snapshots and support reads using the last known fresh position. This keeps per-ping latency and SQL traffic independent of the ETA calculation.

**Q: Could another API instance serve the same tracking stream?**  
Yes. Each API instance subscribes to the same order channel in location Redis and fans out to its own clients. No API instance holds the only copy of order state, and reconnect reads current SQL/Redis data instead of relying on replaying a previous server's messages.

**Q: What clocks matter?**  
PostgreSQL is authoritative for offer deadlines and SQL transition timestamps. Redis timestamps rider pings and evaluates freshness in candidate search. The API uses its clock for the webhook skew check and tracking snapshot time, and the worker uses its clock to calculate BullMQ delays from persisted deadlines.

**Q: Can the model make up a status or access another customer's order?**  
The response status and text are server-derived. Tool names are allowlisted and each tool enforces the original order ID and authenticated access. If NIM fails or is absent, the read-and-render application path remains.

**Q: Does the 73-second run prove offers always go out within seconds?**  
No. It proves 300 orders completed in that local simulated run with zero observed duplicate accepted assignments and capacity violations. Its p95 wait from READY to the first offer was about 51 seconds. Capacity saturation and queued retries matter more to that metric than API request latency.

**Q: What limits real-world deployment today?**  
The checked-in deployment is single-VM and plain HTTP; the original external evaluator has not been verified. Pricing, provider checkout/refund execution, route optimization, reassignment, and several long-running operational concerns are outside the current implementation.

## Source and documentation map

| Start here                                                                                                                                                           | Follow it for                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [`README.md`](../README.md), [`Plan.md`](Plan.md), [`Tech Stack.md`](<Tech Stack.md>)                                                                                | Setup and commands, phase-by-phase intent, and locked technology choices.                                     |
| [`REQUIREMENTS.md`](REQUIREMENTS.md), [`API_CONTRACT.md`](API_CONTRACT.md), [`src/api/openapi.ts`](../src/api/openapi.ts)                                            | Original evaluator contract, proposed details, and the served spec.                                           |
| [`ARCHITECTURE.md`](ARCHITECTURE.md), [`DATABASE.md`](DATABASE.md), [`adr/`](adr/)                                                                                   | Original design rationale, database patterns, and decision records. Some phase-era statements are historical. |
| [`src/api/`](../src/api/), [`src/config/env.ts`](../src/config/env.ts), [`src/infra/clients.ts`](../src/infra/clients.ts), [`src/shared/http/`](../src/shared/http/) | Wiring, environment validation, data connections, errors, and actor rate limits.                              |
| [`src/features/auth/`](../src/features/auth/), [`src/features/orders/`](../src/features/orders/), [`src/features/payments/`](../src/features/payments/)              | Actor identity, order lifecycle, idempotency, and signed payment recording.                                   |
| [`src/worker/main.ts`](../src/worker/main.ts), [`src/infra/queues.ts`](../src/infra/queues.ts), [`src/infra/outbox.ts`](../src/infra/outbox.ts)                      | Consumers, scheduling, outbox publication, and recovery loops.                                                |
| [`src/features/locations/`](../src/features/locations/), [`src/features/dispatch/`](../src/features/dispatch/)                                                       | Redis location/presence and SQL offer/capacity transitions.                                                   |
| [`src/features/tracking/`](../src/features/tracking/), [`src/features/support/`](../src/features/support/)                                                           | SSE, ETA, support evidence, provider tools, and fallback.                                                     |
| [`src/db/`](../src/db/), [`Dockerfile`](../Dockerfile), [`compose.production.yml`](../compose.production.yml)                                                        | Migrations, app packaging, and dependency startup order.                                                      |
| [`test/integration/`](../test/integration/), [`tests/README.md`](../tests/README.md), [`PHASE13_RESULTS.md`](PHASE13_RESULTS.md), [`PROGRESS.md`](PROGRESS.md)       | Race coverage, fixture and report workflow, recorded measurement evidence, and historical gates.              |
