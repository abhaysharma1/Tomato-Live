CREATE TABLE dispatch_attempts (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  attempt_number integer NOT NULL CHECK (attempt_number > 0),
  radius_km double precision NOT NULL CHECK (radius_km > 0),
  candidate_rider_id uuid REFERENCES riders (id) ON DELETE RESTRICT,
  reason_code text NOT NULL CHECK (
    reason_code IN (
      'OFFER_CREATED',
      'RIDER_AT_CAPACITY',
      'RIDER_IN_COOLDOWN',
      'RIDER_NOT_FOUND',
      'NO_FRESH_CANDIDATE'
    )
  ),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX dispatch_attempts_order_created_idx
  ON dispatch_attempts (order_id, created_at, id);
