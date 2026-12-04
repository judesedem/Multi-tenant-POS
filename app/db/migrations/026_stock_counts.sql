-- US-605: stock counts. A full count covers every tracked product in a store;
-- a cycle count covers a category or a chosen set. Each line records what the
-- system expected at the moment it was counted, so sales during the count do
-- not show up as variances. Completing the count adjusts stock by the
-- variances and keeps a report of their value.

CREATE TABLE stock_counts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id      uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('full', 'cycle')),
  blind         boolean NOT NULL DEFAULT true,   -- counters do not see the expected quantity
  status        text NOT NULL DEFAULT 'counting' CHECK (status IN ('counting', 'completed', 'cancelled')),
  note          text NOT NULL DEFAULT '',
  started_by    uuid REFERENCES memberships(id),
  started_at    timestamptz NOT NULL DEFAULT now(),
  completed_by  uuid REFERENCES memberships(id),
  completed_at  timestamptz,
  uncounted     text CHECK (uncounted IN ('unchanged', 'zero'))   -- what completion did with lines nobody counted
);
CREATE INDEX stock_counts_store ON stock_counts (tenant_id, store_id, started_at DESC);

CREATE TABLE stock_count_lines (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  count_id         uuid NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  product_id       uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  expected_qty     integer,            -- system quantity when counted (or at completion, if never counted)
  counted_qty      integer CHECK (counted_qty >= 0),
  unit_cost_cents  integer NOT NULL DEFAULT 0,
  counted_by       uuid REFERENCES memberships(id),
  counted_at       timestamptz,
  UNIQUE (count_id, product_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_counts', 'stock_count_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;
