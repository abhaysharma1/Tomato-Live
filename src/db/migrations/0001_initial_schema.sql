CREATE TABLE users (
  id uuid PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN')),
  email text,
  password_hash text,
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (email IS NULL OR length(email) BETWEEN 3 AND 320),
  CHECK (password_hash IS NULL OR length(password_hash) BETWEEN 1 AND 255)
);

CREATE UNIQUE INDEX users_email_lower_unique
  ON users (lower(email))
  WHERE email IS NOT NULL;

CREATE INDEX users_role_created_at_idx
  ON users (role, created_at DESC);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE riders (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL UNIQUE REFERENCES users (id) ON DELETE RESTRICT,
  capacity integer NOT NULL CHECK (capacity > 0),
  reserved_slots integer NOT NULL DEFAULT 0 CHECK (reserved_slots >= 0),
  active_orders integer NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT riders_capacity_not_exceeded
    CHECK (reserved_slots + active_orders <= capacity)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  restaurant_id uuid NOT NULL REFERENCES restaurants (id) ON DELETE RESTRICT,
  rider_id uuid REFERENCES riders (id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_PENDING', 'REFUNDED')),
  dispatch_status text NOT NULL DEFAULT 'NOT_READY'
    CHECK (dispatch_status IN ('NOT_READY', 'WAITING', 'OFFERED', 'ASSIGNED', 'EXHAUSTED', 'CANCELLED')),
  delivery_latitude double precision NOT NULL CHECK (delivery_latitude BETWEEN -90 AND 90),
  delivery_longitude double precision NOT NULL CHECK (delivery_longitude BETWEEN -180 AND 180),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  placed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  accepted_at timestamptz,
  ready_at timestamptz,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX orders_customer_created_at_idx
  ON orders (customer_id, created_at DESC);

CREATE INDEX orders_restaurant_status_created_at_idx
  ON orders (restaurant_id, status, created_at DESC);

CREATE INDEX orders_rider_status_created_at_idx
  ON orders (rider_id, status, created_at DESC)
  WHERE rider_id IS NOT NULL;

CREATE INDEX orders_ready_unassigned_idx
  ON orders (ready_at, created_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE order_status_history (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  actor_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  from_status text CHECK (
    from_status IS NULL OR
    from_status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
  ),
  to_status text NOT NULL
    CHECK (to_status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  reason_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX order_status_history_order_created_idx
  ON order_status_history (order_id, created_at, id);

CREATE TABLE idempotency_keys (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  response_status integer NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (customer_id, idempotency_key)
);

CREATE TABLE payments (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders (id) ON DELETE RESTRICT,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_PENDING', 'REFUNDED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE payment_events (
  id uuid PRIMARY KEY,
  provider_event_id text NOT NULL UNIQUE CHECK (length(provider_event_id) BETWEEN 1 AND 200),
  event_type text NOT NULL,
  order_id uuid REFERENCES orders (id) ON DELETE RESTRICT,
  amount_minor bigint CHECK (amount_minor IS NULL OR amount_minor >= 0),
  payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
  processing_status text NOT NULL DEFAULT 'RECEIVED'
    CHECK (processing_status IN ('RECEIVED', 'PROCESSED', 'REJECTED')),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX payment_events_order_created_idx
  ON payment_events (order_id, created_at DESC)
  WHERE order_id IS NOT NULL;

CREATE TABLE dispatch_offers (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  rider_id uuid NOT NULL REFERENCES riders (id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'CANCELLED')),
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  expires_at timestamptz NOT NULL,
  reason_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);

CREATE UNIQUE INDEX dispatch_offers_one_pending_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'PENDING';

CREATE UNIQUE INDEX dispatch_offers_one_accepted_per_order
  ON dispatch_offers (order_id)
  WHERE status = 'ACCEPTED';

CREATE INDEX dispatch_offers_rider_pending_expiry_idx
  ON dispatch_offers (rider_id, expires_at)
  WHERE status = 'PENDING';

CREATE INDEX dispatch_offers_expiry_idx
  ON dispatch_offers (expires_at, id)
  WHERE status = 'PENDING';

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  published_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX outbox_events_unpublished_available_idx
  ON outbox_events (available_at, created_at, id)
  WHERE published_at IS NULL;

CREATE INDEX outbox_events_aggregate_idx
  ON outbox_events (aggregate_type, aggregate_id, created_at);
