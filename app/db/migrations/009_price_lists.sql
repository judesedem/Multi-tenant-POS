-- US-306: price lists (e.g. wholesale, airport store). A store can use a
-- list for everything sold there; a customer can be put on a list too (their
-- "customer group"). A product missing from a list sells at its normal price.
-- Which list wins: the customer's, then the store's, then the product price.

CREATE TABLE price_lists (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX price_lists_name ON price_lists (tenant_id, lower(name));

CREATE TABLE price_list_items (
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  price_list_id  uuid NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
  product_id     uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  price_cents    integer NOT NULL CHECK (price_cents >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (price_list_id, product_id)
);
CREATE INDEX price_list_items_product ON price_list_items (product_id);

ALTER TABLE stores ADD COLUMN price_list_id uuid REFERENCES price_lists(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN price_list_id uuid REFERENCES price_lists(id) ON DELETE SET NULL;
-- The list a line was priced from, if any (kept even if the list is deleted later).
ALTER TABLE sale_lines ADD COLUMN price_list_name text NOT NULL DEFAULT '';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['price_lists', 'price_list_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
