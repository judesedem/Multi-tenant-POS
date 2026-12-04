-- US-507: daily settlement statements per payment gateway. Each closed
-- business day, every gateway (card acquirer, mobile money provider) pays out
-- what it collected less its fees. The statement is what the gateway says it
-- took; the report compares it with what the tills recorded.

CREATE TABLE settlement_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  gateway         text NOT NULL CHECK (gateway IN ('card', 'mobile_money')),
  business_date   date NOT NULL,
  gross_cents     integer NOT NULL,      -- collected that day
  refunds_cents   integer NOT NULL,      -- paid back that day (zero or less)
  fees_cents      integer NOT NULL,
  net_cents       integer NOT NULL,      -- paid out to the business
  transactions    integer NOT NULL,
  payout_ref      text NOT NULL,
  settled_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, gateway, business_date)
);

ALTER TABLE settlement_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlement_batches
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
