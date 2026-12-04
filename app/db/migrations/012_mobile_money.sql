-- US-503: mobile money. The till asks the provider to charge the customer's
-- phone; the customer approves on their handset; the provider confirms by a
-- signed webhook. A sale can only use a confirmed request, once.

CREATE TABLE momo_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id        uuid NOT NULL REFERENCES stores(id),
  register_id     uuid NOT NULL REFERENCES registers(id),
  provider        text NOT NULL,                     -- e.g. mock_momo
  network         text NOT NULL DEFAULT '',          -- MTN, Telecel, AirtelTigo…
  provider_ref    text NOT NULL UNIQUE,              -- the provider's transaction id
  phone           text NOT NULL,
  amount_cents    integer NOT NULL CHECK (amount_cents > 0),
  currency        text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'successful', 'failed', 'expired')),
  failure_reason  text NOT NULL DEFAULT '',
  sale_id         uuid REFERENCES sales(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES memberships(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  confirmed_at    timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX momo_requests_status ON momo_requests (tenant_id, status, created_at DESC);

-- Every webhook delivery, kept for reconciliation and disputes.
CREATE TABLE momo_webhook_events (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid REFERENCES tenants(id) ON DELETE CASCADE,
  provider_ref  text NOT NULL,
  status        text NOT NULL,
  payload       jsonb NOT NULL,
  signature_ok  boolean NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX momo_webhook_events_ref ON momo_webhook_events (provider_ref);

ALTER TABLE payments ADD COLUMN momo_request_id uuid REFERENCES momo_requests(id);
CREATE UNIQUE INDEX payments_momo_request ON payments (momo_request_id) WHERE momo_request_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['momo_requests', 'momo_webhook_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
