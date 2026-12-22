# API and test coverage inventory

Inventory checked against the current source tree. Source references use paths
relative to the repository root. HTTP success/error codes are those implemented
or documented; business-error codes are not claimed evaluator-verified.

## Actual HTTP surface

| ID  | Method/path                                        | Auth and request                                                                                                     | Response / transition                                                                                           | Prerequisites and test coverage                                                                                                                                                            |
| --- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A01 | `GET /health`                                      | Public                                                                                                               | `200 {"status":"ok"}`                                                                                           | API process. Existing `test/api/app.test.ts`.                                                                                                                                              |
| A02 | `GET /ready`                                       | Public                                                                                                               | `200` or `503`; checks PostgreSQL and location Redis                                                            | API + DB + location Redis. Existing API test.                                                                                                                                              |
| A03 | `POST /api/auth/register`                          | Public; `{email,password,display_name}`                                                                              | `201 {id,token}`; customer only                                                                                 | PostgreSQL. Existing `test/integration/auth.test.ts`; no public user enumeration test.                                                                                                     |
| A04 | `POST /api/auth/login`                             | Public; `{email,password}`                                                                                           | `200 {id,role,token}`                                                                                           | PostgreSQL. Existing auth tests.                                                                                                                                                           |
| A05 | `GET /api/auth/me`                                 | Bearer JWT                                                                                                           | `200` signed actor claims                                                                                       | Existing auth middleware/API tests.                                                                                                                                                        |
| A06 | `POST /api/eval/actors`                            | Public only with `ENABLE_EVAL_ENDPOINTS=true`; rider/restaurant/customer counts, `near`, `rider_capacity`            | `201` exact `riders`, `restaurants`, `customers` arrays with IDs/tokens                                         | PostgreSQL; actor bounds in `src/features/auth/routes.ts`. Existing auth integration tests.                                                                                                |
| A07 | `POST /api/orders`                                 | Customer bearer; `Idempotency-Key`; `{restaurant_id,delivery_location:{lat,lng},total_minor}`                        | `201 {id,status,total}`; creates `PLACED` and payment-pending record                                            | PostgreSQL. Same actor/key/body replays original response; same key/different body conflicts. Existing order integration tests. No catalog/checkout.                                       |
| A08 | `GET /api/orders/:orderId`                         | Authenticated owner/participant                                                                                      | Current state including `id,status,total,payment_status,dispatch_status,timestamps`                             | PostgreSQL. Existing order tests.                                                                                                                                                          |
| A09 | `POST /api/orders/:orderId/status`                 | Restaurant for `ACCEPTED`,`READY`; assigned rider for `PICKED_UP`,`DELIVERED`; `{status}`                            | Current order JSON; legal path `PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED`; cancellation rules in API contract  | PostgreSQL; `ACCEPTED` requires successful payment. Existing order and dispatch tests.                                                                                                     |
| A10 | `POST /api/payments/webhook`                       | Public; exact raw JSON body `{id,type:"payment.succeeded",data:{order_id,amount}}`; `X-Signature: t=<unix>,v1=<hex>` | `200 {"received":true}` on first valid event; replay `409`; invalid signature `401`; business mismatch rejected | Configured shared webhook secret; HMAC-SHA256 over bytes `<t>.<raw body>`. No checkout/provider API. Existing payment integration tests.                                                   |
| A11 | `POST /api/riders/:riderId/location`               | Rider-owned JWT; `{lat,lng,speed?,heading?}`                                                                         | `204`; Redis GEO/presence/location write and tracking fanout                                                    | Location Redis. Online freshness is 60s. Existing location tests.                                                                                                                          |
| A12 | `GET /api/riders/:riderId/offers`                  | Rider-owned JWT                                                                                                      | `200 {"offers":[{"offer_id","order_id"}]}`                                                                      | Worker/queue + PostgreSQL + Redis for new dispatch. Existing dispatch tests.                                                                                                               |
| A13 | `POST /api/riders/:riderId/offers/:offerId/accept` | Rider-owned JWT; empty JSON body accepted                                                                            | `200 {offer_id,order_id,rider_id,dispatch_status:"ASSIGNED"}`                                                   | Offer must be pending/unexpired; PostgreSQL assignment locks. Existing dispatch tests.                                                                                                     |
| A14 | `GET /api/orders/:orderId/track`                   | Bearer JWT; owner/restaurant/assigned rider/admin                                                                    | SSE: `tracking.snapshot`, `order.status`, `rider.location`                                                      | API, PostgreSQL, location Redis and subscriber fanout. 15s heartbeat, 30s reconciliation. Existing tracking tests; k6 built-in WebSocket/SSE client coverage is not presently implemented. |
| A15 | `POST /api/support/ask`                            | Bearer JWT; `{order_id,question}`                                                                                    | Proposed grounded answer fields; deterministic fallback if provider unavailable                                 | PostgreSQL, optional NVIDIA NIM. Existing support tests use controlled doubles; no provider required for deterministic API path.                                                           |
| A16 | `GET /docs`, `GET /docs/openapi.json`              | Public                                                                                                               | Swagger UI / OpenAPI 3.1                                                                                        | API process.                                                                                                                                                                               |

Routes are registered in `src/api/app.ts`; feature validators and handlers are
in `src/features/{auth,orders,payments,locations,dispatch,tracking,support}`.
The global error envelope is implemented in `src/shared/http/errors.ts`.

## Lifecycle and operational behavior

1. An evaluation customer creates an order at a provisioned restaurant with a
   client-supplied integer `total_minor`; there is no menu, address book,
   restaurant listing, checkout, or payment-intent endpoint.
2. A test client may send the documented signed `payment.succeeded` webhook.
   This exercises signature verification and persistence but is **not** a
   provider checkout/sandbox flow. Paid orders may then be accepted by the
   restaurant; payment success does not auto-accept.
3. Restaurant advances `PLACED→ACCEPTED→READY`. READY is an outbox event.
4. The separate worker publishes outbox work to BullMQ, searches fresh Redis
   rider locations and creates a 30-second offer while reserving capacity.
   Retry/reconciliation may later offer again; expired-rider cooldown defaults
   to 60 seconds. Worker is `src/worker/main.ts`, queue setup is
   `src/infra/queues.ts`, and dispatch is `src/features/dispatch/service.ts`.
5. Rider polls the exact offers endpoint, accepts an offer, then advances
   `READY→PICKED_UP→DELIVERED`. Location pings are stored in Redis and fan out
   to SSE. Acceptance locks order→offer→rider; capacity is constrained by DB.

## Data model and auditable columns

Versioned SQL: `src/db/migrations/0001_initial_schema.sql` and
`0002_dispatch_attempts.sql`. Tables:

- `users(id,role,email,password_hash,display_name,created_at,updated_at)`
- `restaurants(id,user_id,name,latitude,longitude,created_at,updated_at)`
- `riders(id,user_id,capacity,reserved_slots,active_orders,created_at,updated_at)`
- `orders(id,customer_id,restaurant_id,rider_id,status,payment_status,dispatch_status,delivery_latitude,delivery_longitude,total_minor,placed_at,accepted_at,ready_at,picked_up_at,delivered_at,cancelled_at,created_at,updated_at)`
- `order_status_history(id,order_id,actor_user_id,from_status,to_status,reason_code,created_at)`
- `idempotency_keys(id,customer_id,idempotency_key,request_hash,order_id,response_status,response_body,created_at)`
- `payments(id,order_id,amount_minor,status,created_at,updated_at)`
- `payment_events(id,provider_event_id,event_type,order_id,amount_minor,payload_hash,processing_status,processed_at,created_at)`
- `dispatch_offers(id,order_id,rider_id,status,attempt_number,expires_at,reason_code,created_at,resolved_at)`
- `outbox_events(id,aggregate_type,aggregate_id,event_type,payload,available_at,lease_until,published_at,attempt_count,last_error_code,created_at)`
- `dispatch_attempts(id,order_id,attempt_number,radius_km,candidate_rider_id,reason_code,created_at)`

`orders.total_minor` and payment amounts are integer minor units. There is no
currency column, refund-provider integration, or provider-side transaction ID.
Payment success for cancelled order becomes `REFUND_PENDING`; no actual refund
is issued by the current backend.

## Existing suite map and planned test IDs

| IDs                                                                                  | Existing evidence                                                                                                                          |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| F01 auth/role and eval actor shape                                                   | `test/api/auth-middleware.test.ts`, `test/integration/auth.test.ts`, `test/api/app.test.ts`                                                |
| F02 restaurant/menu/address                                                          | **Blocked / not applicable**: these capabilities do not exist.                                                                             |
| F03 invalid checkout                                                                 | **Partial**: order request validation and idempotency are tested; no checkout/items/quantity/price API exists.                             |
| F04 payment success; F06 signature/replay/amount                                     | `test/integration/payments.test.ts`; raw-body HMAC behavior is in `src/features/payments/routes.ts`.                                       |
| F05 payment failure/abandonment; F07 refund                                          | **Blocked/partial**: no provider failure or refund endpoint; pending and refund-pending state are testable by signed webhook/cancellation. |
| F08 rejection/delay                                                                  | **Partial**: cancellation/state paths exist; no restaurant rejection endpoint/state.                                                       |
| F09 no eligible rider; F10 online/offline/capacity                                   | `test/integration/dispatch.test.ts`, `locations.test.ts`, `outbox.test.ts`.                                                                |
| F11 pickup/delivery; F13 final reconciliation                                        | `orders.test.ts`, `dispatch.test.ts`, simulator audit in `scripts/simulate.ts`.                                                            |
| F12 SSE authorization/fanout/reconnect                                               | `tracking.test.ts`, `tracking-replicas.test.ts`.                                                                                           |
| C01 duplicate order; C02 capacity contention; C03 competing dispatch                 | `test/integration/orders.test.ts`, `dispatch.test.ts`.                                                                                     |
| C04 webhook replay; C05 cancellation/payment/dispatch; C06 duplicate delivery/accept | `payments.test.ts`, `dispatch.test.ts`, `orders.test.ts`.                                                                                  |
| C07 location cleanup race; C08 acceptance/expiry/offline                             | `locations.test.ts`, `dispatch.test.ts`.                                                                                                   |

Some integration tests skip when `TEST_DATABASE_URL`/`TEST_REDIS_URL` are absent.
The full existing suite is the evidence source for those tests; this harness
must report whether they actually ran. No unsupported feature is counted as a
pass.

## Explicit coverage blockers

- No catalog/menu, restaurant discovery, saved address, checkout, payment
  provider sandbox adapter, payment failure/intent endpoint, or actual refund
  integration. A webhook test is not a genuine payment-provider checkout.
- No restaurant inbox/listing or rejection endpoint; restaurant order visibility
  is through participant-scoped `GET /api/orders/:id`.
- Current evaluation hook caps rider actors at 100, below the larger plan
  profiles. Customers are capped at 100 and restaurants at 50.
- SSE is supported by the API; current k6 setup has no SSE assertion client.
- A read-only audit requires a separately provisioned least-privilege DB role
  and an explicitly isolated database. Never point it at an unknown target.
- Existing schema records offer and status history but does not persist GPS
  history or a refund ledger. Those audits are unavailable, not zero.
