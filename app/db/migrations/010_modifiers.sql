-- US-305: modifiers (oat milk, extra shot, no sugar…). A group holds the
-- options and the rule for choosing: required or optional, one or several.
-- A group can be attached to many products.

CREATE TABLE modifier_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  required    boolean NOT NULL DEFAULT false,   -- at least one option must be chosen
  multiple    boolean NOT NULL DEFAULT false,   -- more than one option may be chosen
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX modifier_groups_name ON modifier_groups (tenant_id, lower(name));

CREATE TABLE modifiers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  group_id     uuid NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  name         text NOT NULL,
  price_cents  integer NOT NULL DEFAULT 0 CHECK (price_cents BETWEEN -10000000 AND 10000000),
  sort_order   integer NOT NULL DEFAULT 0,
  active       boolean NOT NULL DEFAULT true
);
CREATE INDEX modifiers_group ON modifiers (group_id, sort_order);

CREATE TABLE product_modifier_groups (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  group_id    uuid NOT NULL REFERENCES modifier_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (product_id, group_id)
);
CREATE INDEX product_modifier_groups_group ON product_modifier_groups (group_id);

-- What was chosen, as sold: [{ "group": "Milk", "name": "Oat", "price_cents": 300 }].
-- unit_price_cents already includes the modifier prices.
ALTER TABLE sale_lines ADD COLUMN modifiers jsonb NOT NULL DEFAULT '[]';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['modifier_groups', 'modifiers', 'product_modifier_groups'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
