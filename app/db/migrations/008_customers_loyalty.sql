-- EP-07: customers at checkout (US-701), purchase history (US-702),
-- points loyalty (US-703) and marketing consent (US-704).

CREATE TABLE customers (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                 text NOT NULL,
  phone                text NOT NULL DEFAULT '',
  phone_digits         text NOT NULL DEFAULT '',   -- digits only, for matching "024 412 3456" with "+233244123456"
  email                text NOT NULL DEFAULT '',   -- lower case
  notes                text NOT NULL DEFAULT '',
  marketing_consent    boolean NOT NULL DEFAULT false,
  consent_updated_at   timestamptz,
  points_balance       integer NOT NULL DEFAULT 0,
  created_by           uuid REFERENCES memberships(id),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (phone_digits <> '' OR email <> '')
);
CREATE INDEX customers_phone ON customers (tenant_id, phone_digits) WHERE phone_digits <> '';
CREATE INDEX customers_email ON customers (tenant_id, email) WHERE email <> '';
CREATE INDEX customers_name ON customers (tenant_id, lower(name));

-- US-704: every consent given or withdrawn, with when, how and who recorded it.
CREATE TABLE customer_consent_events (
  id           bigserial PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id  uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  consented    boolean NOT NULL,
  source       text NOT NULL CHECK (source IN ('till', 'back_office', 'customer_request', 'import')),
  member_id    uuid REFERENCES memberships(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_consent_events_customer ON customer_consent_events (customer_id, created_at DESC);

-- US-703: append-only points ledger; customers.points_balance is its running total.
CREATE TABLE loyalty_ledger (
  id             bigserial PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id    uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  sale_id        uuid REFERENCES sales(id) ON DELETE SET NULL,
  change         integer NOT NULL CHECK (change <> 0),
  balance_after  integer NOT NULL,
  reason         text NOT NULL CHECK (reason IN ('earn', 'redeem', 'refund', 'adjust')),
  note           text NOT NULL DEFAULT '',
  member_id      uuid REFERENCES memberships(id),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX loyalty_ledger_customer ON loyalty_ledger (customer_id, created_at DESC);

ALTER TABLE sales ADD COLUMN customer_id uuid REFERENCES customers(id) ON DELETE SET NULL;
ALTER TABLE sales ADD COLUMN points_earned integer NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN points_redeemed integer NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN loyalty_discount_cents integer NOT NULL DEFAULT 0;
-- How much of the sale's points have been reversed by refunds so far.
ALTER TABLE sales ADD COLUMN points_earned_reversed integer NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN points_redeemed_returned integer NOT NULL DEFAULT 0;
CREATE INDEX sales_customer ON sales (tenant_id, customer_id, sold_at DESC) WHERE customer_id IS NOT NULL;

-- Loyalty rules per business. Defaults: 1 point per whole currency unit
-- spent; each point is worth 1 minor unit (100 points = 1.00) when redeemed.
ALTER TABLE tenants ADD COLUMN loyalty_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN loyalty_points_per_unit numeric(8,2) NOT NULL DEFAULT 1 CHECK (loyalty_points_per_unit >= 0);
ALTER TABLE tenants ADD COLUMN loyalty_point_value_cents numeric(8,2) NOT NULL DEFAULT 1 CHECK (loyalty_point_value_cents > 0);
ALTER TABLE tenants ADD COLUMN loyalty_min_redeem_points integer NOT NULL DEFAULT 100 CHECK (loyalty_min_redeem_points >= 1);
ALTER TABLE tenants ADD COLUMN loyalty_max_redeem_pct integer NOT NULL DEFAULT 50 CHECK (loyalty_max_redeem_pct BETWEEN 1 AND 100);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers', 'customer_consent_events', 'loyalty_ledger'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
