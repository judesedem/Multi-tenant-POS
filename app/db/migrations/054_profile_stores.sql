-- US-104: logo, number and date locale. US-301: a time zone and tax rules per
-- store, and the device each register runs on.

ALTER TABLE tenants
  ADD COLUMN locale text NOT NULL DEFAULT '',       -- '': the device's own
  ADD COLUMN logo   text NOT NULL DEFAULT '';       -- a data: URL (PNG or JPEG)

ALTER TABLE stores ADD COLUMN timezone text;        -- NULL: the business's

ALTER TABLE registers
  ADD COLUMN device_id text NOT NULL DEFAULT '',
  ADD COLUMN device_changed_at timestamptz;

-- "In this store, products taxed at X are taxed at Y instead."
CREATE TABLE store_tax_rules (
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id            uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  tax_rate_id         uuid NOT NULL REFERENCES tax_rates(id) ON DELETE CASCADE,
  applied_tax_rate_id uuid NOT NULL REFERENCES tax_rates(id) ON DELETE CASCADE,
  PRIMARY KEY (store_id, tax_rate_id)
);
CREATE INDEX store_tax_rules_tenant ON store_tax_rules (tenant_id);
ALTER TABLE store_tax_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON store_tax_rules USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
CREATE POLICY store_scope ON store_tax_rules AS RESTRICTIVE
  USING (current_store_ids() IS NULL OR store_id = ANY (current_store_ids()))
  WITH CHECK (current_store_ids() IS NULL OR store_id = ANY (current_store_ids()));
GRANT SELECT, INSERT, UPDATE, DELETE ON store_tax_rules TO pos_app;

-- The time zone a store's days are counted in.
CREATE FUNCTION store_tz(uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT timezone FROM stores WHERE id = $1), (SELECT timezone FROM tenants WHERE id = current_tenant_id()))
$$;
