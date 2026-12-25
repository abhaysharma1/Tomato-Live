# Tomato Live — Architecture

This is the root architecture reference for the implemented backend. It describes
the source and migrations, not a verified live deployment or external evaluator
pass. See [README.md](README.md) for setup, demo access, API contracts, and AI usage.

## 1. System diagram and responsibilities

```mermaid
flowchart TD
    Clients["Customers, restaurants, riders, evaluators"]
    Proxy["Caddy: HTTP ingress, port 80"]
    API["Express API: auth, orders, payments, locations, SSE, support"]
    Worker["Separate worker: dispatch, expiry, outbox, reconciliation"]
    DB[("PostgreSQL: durable business state and outbox")]
    Location[("Location Redis: GEO, presence, rate limits, Pub/Sub")]
    Queue[("Queue Redis: BullMQ, AOF, noeviction")]
    LLM["NVIDIA NIM: allowlisted function calls"]

    Clients -->|"HTTP requests and SSE connections"| Proxy
    Proxy --> API
    API -->|"Transactions and snapshots"| DB
    API -->|"Pings, snapshots, subscriptions"| Location
    API -->|"Optional support consultation"| LLM
    Worker -->|"Claim outbox; mutate offers and assignments"| DB
    Worker -->|"Enqueue and consume jobs"| Queue
    Worker -->|"Candidate lookup and tracking publication"| Location
```

One TypeScript modular monolith produces one application image with independent
API and worker entrypoints. Dispatch never executes inside an HTTP request.
Local development calls the API directly; the deployment configuration adds
Caddy. PostgreSQL and Redis have no published host ports in the production
Compose file. The current proxy configuration is **HTTP only**, not TLS.

| Component        | Responsibility                                                                     | Source                                                                               |
| ---------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| API              | HTTP validation, JWT/role/ownership checks, business requests, SSE, OpenAPI        | `src/api/app.ts`, `src/api/server.ts`                                                |
| Feature modules  | Routes handle HTTP; services orchestrate; repositories hold SQL                    | `src/features/{auth,orders,payments,locations,dispatch,tracking,support}`            |
| Worker           | Dispatch/expiry consumers, outbox publisher, periodic repair jobs                  | `src/worker/main.ts`, `src/infra/outbox.ts`                                          |
| PostgreSQL       | Assignment/capacity authority, orders/payments, idempotency, durable event records | `src/db/migrations/`                                                                 |
| Location Redis   | Latest rider position, freshness, spatial candidates, tracking fanout, rate limits | `src/features/locations/`, `src/features/tracking/`, `src/shared/http/rate-limit.ts` |
| Queue Redis      | BullMQ transport for `dispatch`, `offer-expiry`, `maintenance`                     | `src/infra/queues.ts`                                                                |
| Support provider | Bounded, optional read-only tool consultation                                      | `src/features/support/nim-provider.ts`                                               |

## 2. Durable data model

UUIDs are application-generated. Times use PostgreSQL `timestamptz`; external
timestamps are UTC RFC 3339. Money is stored as nonnegative `bigint` minor units
and returned as safe-integer JSON `total`. Currency and server-side catalog
pricing are not implemented.

```mermaid
erDiagram
    users ||--o| restaurants : owns
    users ||--o| riders : owns
    users ||--o{ orders : customer
    restaurants ||--o{ orders : fulfills
    riders o|--o{ orders : assigned
    orders ||--o{ order_status_history : records
    users o|--o{ order_status_history : actor
    users ||--o{ idempotency_keys : scopes
    orders ||--o{ idempotency_keys : references
    orders ||--o| payments : payment
    orders o|--o{ payment_events : references
    orders ||--o{ dispatch_offers : receives
    riders ||--o{ dispatch_offers : receives
    orders ||--o{ dispatch_attempts : records
    riders o|--o{ dispatch_attempts : candidate
```

Relationships above reflect foreign keys and nullable associations. Outbox
aggregate references are logical, not SQL foreign keys. The migration ledger is
independent of the business entities.

| Table                  | Key fields and purpose                                                                                                                      | Constraints / important behavior                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `users`                | `id`, `role`, optional `email`/`password_hash`, `display_name`                                                                              | Roles: `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`; case-insensitive unique non-null email                      |
| `restaurants`          | `id`, `user_id`, name, pickup coordinates                                                                                                   | Unique user profile; coordinate bounds                                                                         |
| `riders`               | `id`, `user_id`, `capacity`, `reserved_slots`, `active_orders`                                                                              | Unique user profile; positive capacity; nonnegative counters; counter sum cannot exceed capacity               |
| `orders`               | Customer/restaurant IDs, nullable rider ID, lifecycle/payment/dispatch statuses, delivery coordinates, `total_minor`, transition timestamps | Foreign keys and status/value checks; index for READY/unassigned repair                                        |
| `order_status_history` | Order ID, nullable actor user ID, from/to status, reason, timestamp                                                                         | Durable transition history; application enforces legal transitions                                             |
| `idempotency_keys`     | Customer/key, canonical request hash, order ID, stored HTTP response                                                                        | Unique `(customer_id, idempotency_key)`; response committed with the order                                     |
| `payments`             | Order ID, amount, status                                                                                                                    | At most one payment row per order                                                                              |
| `payment_events`       | Unique provider event ID, optional order ID, amount, payload hash, processing status                                                        | Replays rejected; signed business rejections may be recorded without a matching order                          |
| `dispatch_offers`      | Order/rider IDs, status, attempt number, expiry/resolution times                                                                            | Partial unique indexes allow at most one PENDING and one ACCEPTED offer per order                              |
| `dispatch_attempts`    | Order ID, optional candidate rider, radius, attempt number, reason                                                                          | Evidence for candidate rejection and no-fresh-candidate outcomes                                               |
| `outbox_events`        | Aggregate type/ID, event type, JSON payload, availability, lease/publication times, retry/error metadata                                    | Business mutation and event commit together; due unpublished rows indexed                                      |
| `schema_migrations`    | Applied version and checksum ledger                                                                                                         | Forward-only runner rejects modified/missing applied migrations and serializes execution with an advisory lock |

Business tables are created in
[`0001_initial_schema.sql`](src/db/migrations/0001_initial_schema.sql);
[`0002_dispatch_attempts.sql`](src/db/migrations/0002_dispatch_attempts.sql)
adds dispatch evidence. The migration runner owns the migration ledger. Do not
edit applied migrations; add a new version.

### Redis state

- `riders:geo`: rider positions for distance-ordered candidate lookup.
- `riders:last_seen` and per-rider location hashes: latest server-received
  location and freshness, updated together by Lua.
- `tracking:rider-orders:<riderId>`: cached active-order mapping with a repair
  TTL; order-scoped Pub/Sub channels distribute updates across API replicas.
- Rate-limit keys: actor/route-scoped fixed-window counters.
- A separate Redis instance holds BullMQ jobs, delayed work, and retry state.

Location writes do not insert SQL history. A rider silent for 60 seconds is
excluded from dispatch. Location Redis is advisory: even with AOF enabled in
Compose, it is not the durable authority for assignment or capacity.

## 3. Order, payment, and dispatch flow

1. A customer creates an order with `Idempotency-Key`. The order, request hash,
   and stored response commit in one transaction. Same key/body replays the
   response; a different body returns `409`.
2. A signed `payment.succeeded` webhook is verified against exact raw bytes,
   timestamp tolerance, and configured secret. A unique provider event ID and
   payment/order update commit together. Repeated event IDs return `409`.
3. The restaurant advances `PLACED → ACCEPTED → READY`; acceptance requires
   successful payment. READY writes an `ORDER_READY` outbox event atomically.
4. The worker claims outbox rows with a recoverable lease, commits the claim,
   enqueues using a stable event UUID job ID, then marks publication.
5. Dispatch searches fresh riders nearest-first at 2, 5, then 10 km, outside SQL
   transactions. Each candidate is rechecked for freshness before reservation.
6. A transaction locks the order, verifies it remains eligible, checks cooldown,
   conditionally reserves rider capacity, creates a PENDING offer with a
   database-clock 30-second deadline, and writes `OFFER_CREATED`.
7. The rider polls offers and accepts. The acceptance transaction locks
   order → offer → rider, rechecks the deadline after locking, converts one
   reservation to one active order, and records the assignment.
8. Expiry releases a pending reservation once and writes another dispatch event.
   A delayed expiry job does not extend the deadline. Cancellation/delivery
   release capacity transactionally; repeated successful acceptance and terminal
   status requests do not double-count.

The normal lifecycle is `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`.
Customers may cancel before ACCEPTED; restaurant/admin cancellation is allowed
before PICKED_UP. Paid cancellations are marked `REFUND_PENDING`; there is no
refund-provider integration. Assigned riders who go offline remain assigned.

### Concurrency and recovery guarantees

- Lock order is order → offer(s) → rider(s), sorting multiple rider IDs.
  Transactions use one checked-out `pg` client, rollback on failure, and release
  in `finally`; SQL values are parameterized.
- Conditional counter updates and SQL constraints prevent over-capacity
  reservations; unique offer indexes and order locking prevent duplicate
  assignments. Redis distributed locks are not used.
- Redis, queue, and LLM calls do not run while database locks are held. Transient
  deadlocks/serialization failures use bounded transaction retries.
- Outbox delivery is **at least once**, not exactly once. Consumers must be
  idempotent; stable IDs reduce duplicates but do not replace SQL checks.
- The worker polls the outbox each second and reconciles READY/unassigned orders
  and expired offers every 30 seconds. With no eligible rider, dispatch retries
  after 5–10 seconds.
- Redis failures return explicit unavailability rather than treating riders as
  online. Durable orders survive queue loss; fresh rider pings and reconciliation
  restore useful work.

## 4. Tracking and AI boundaries

SSE at `GET /api/orders/:id/track` requires an authorized participant. Each API
process has one Redis subscriber with local fanout. Authorization precedes
headers; subscription precedes the emitted snapshot. Heartbeats run every
15 seconds, snapshots reconcile every 30 seconds, and slow-client buffering is
bounded to 32 frames. Reconnect obtains a new snapshot, not a durable event replay.

ETA is approximate: Haversine distance × road multiplier ÷ average speed.
Before pickup it includes rider → restaurant → customer and a 300-second pickup
buffer; after pickup it uses rider → customer. Unassigned/stale riders have no
ETA; delivered orders report zero. It is not a traffic-aware routing service.

`POST /api/support/ask` may consult NVIDIA NIM through exactly these tools:
`get_order_details`, `get_rider_tracking`, `get_dispatch_details`, `classify_delay`.
Each tool checks ownership and the requested order ID. Tools cannot mutate state,
execute arbitrary SQL, or expose precise tracking coordinates to the model.
Consultation is bounded to four tool calls/iterations and an eight-second
per-request timeout, not an eight-second total end-to-end budget. Final answer,
status, ETA, and delay classification are server-derived facts. Missing provider
credentials or provider errors fall back to deterministic support.

## 5. Design trade-offs

| Decision                              | Benefit                                                                  | Cost / limitation                                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Modular monolith, separate API/worker | One codebase/image; dispatch can scale independently of HTTP             | Shared schema and release coupling; not independently owned microservices                                   |
| Raw SQL with PostgreSQL authority     | Explicit locks, constraints, transaction boundaries, and query plans     | More hand-written mapping/migrations and careful lock-order review                                          |
| Separate location/queue Redis         | High-frequency pings avoid SQL; queue persistence/noeviction is isolated | Additional process/memory cost; presence can change after candidate selection                               |
| Transactional outbox                  | No lost durable intent between SQL commit and queue publication          | At-least-once delivery, polling latency, leases/reconciliation, duplicate handling                          |
| Reserve at offer creation             | Capacity is protected during the rider's 30-second decision window       | Silent riders temporarily occupy slots; cooldown and expiry add state                                       |
| SSE and Pub/Sub                       | Simple server-to-client streaming and replica fanout                     | No durable event replay; reconnect/snapshot repair required; authenticated clients must send bearer headers |
| Haversine ETA                         | Cheap, deterministic, no external map dependency                         | No road network, traffic, or route-batching accuracy                                                        |
| Deterministic support output          | Status/ETA cannot be invented by model prose; works without provider     | Less conversational flexibility; provider adds latency without owning final facts                           |
| Single-VM Compose and HTTP ingress    | Small operational footprint, static-IP bootstrap                         | Single-host failure domain; no TLS, automated failover, or verified backup/restore                          |
| Client-supplied total                 | Keeps the approved API small without a menu/catalog                      | Not server-priced or independently verified; unsuitable as trusted production pricing                       |

## 6. Security, operations, and verification limits

JWTs use HS256, expiry, issuer/audience checks, and role/ownership guards.
Passwords use bcrypt. Validation uses Zod; Pino redacts tokens, passwords,
authorization, webhook signatures, raw bodies, and precise customer locations.
High-frequency successful pings are sampled at debug level.

`ENABLE_EVAL_ENDPOINTS` controls public actor provisioning. Keep it disabled for
normal deployments; only enable it on an isolated evaluation instance with no
real customer data. Store JWT, webhook, database, and provider secrets outside
Git. Example credentials are disposable development fixtures, not live logins.

The production Compose configuration runs migrations before API/worker startup,
uses an unprivileged application container, and persists PostgreSQL/Redis volumes.
Volumes are not backups. `/health` is liveness; `/ready` checks PostgreSQL and
location Redis, **not** worker health or complete queue processing.

Tests cover API behavior, real-service concurrency cases, outbox recovery,
tracking replicas, and support authorization. Service-backed checks require
dedicated test targets; disabled/absent prerequisites can produce skips.
Simulator/k6 results must be measured in the target environment, not inferred
from source or older local runs.

No live URL, incognito pass, external evaluator result, TLS deployment,
backup/restore drill, surge-aware dispatch, or shared-route batching is claimed.
Required public route patterns and field names remain unchanged; internal
Express parameter names such as `orderId`/`riderId` identify the same URL slots
documented as `:id`. Unspecified evaluator payload details remain proposals.
