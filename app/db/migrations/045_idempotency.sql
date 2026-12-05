-- TE-03: idempotency keys on every write API. A client sends the same
-- Idempotency-Key when it retries a write; the first response is stored and
-- replayed, so a retry after a lost response never applies a write twice.
-- Keys are scoped to the caller (staff member, API key or platform admin)
-- and kept for 24 hours.
CREATE TABLE idempotency_keys (
  scope            text NOT NULL,
  key              text NOT NULL,
  tenant_id        uuid REFERENCES tenants(id) ON DELETE CASCADE,
  method           text NOT NULL,
  path             text NOT NULL,
  request_hash     text NOT NULL,
  state            text NOT NULL DEFAULT 'in_progress' CHECK (state IN ('in_progress', 'done')),
  response_status  integer,
  response_type    text,
  response_body    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz,
  PRIMARY KEY (scope, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);
