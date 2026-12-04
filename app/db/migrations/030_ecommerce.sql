-- US-1004: two-way sync of products and stock with an online store
-- (Shopify-style; simulated). One store's stock is what the shop sells.
-- Catalogue changes flow both ways; when both sides changed the same
-- product, the POS wins. Stock always follows the POS: online orders
-- arrive by signed webhook and come off POS stock, then the POS quantity is
-- pushed back, overwriting anything that differs online.

CREATE TABLE ecommerce_connections (
  tenant_id       uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  platform        text NOT NULL CHECK (platform IN ('shopify')),
  shop_domain     text NOT NULL UNIQUE,
  store_id        uuid NOT NULL REFERENCES stores(id),
  webhook_secret  text NOT NULL,
  connected_at    timestamptz NOT NULL DEFAULT now(),
  last_sync_at    timestamptz,
  last_sync_summary jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE ecommerce_links (
  id                  bigserial PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  product_id          uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  external_id         text NOT NULL,
  synced_title        text NOT NULL,        -- the values both sides agreed on at the last sync
  synced_price_cents  integer NOT NULL,
  synced_qty          integer NOT NULL,
  synced_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, product_id),
  UNIQUE (tenant_id, external_id)
);

CREATE TABLE ecommerce_orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  external_order_id  text NOT NULL,
  order_number       text NOT NULL DEFAULT '',
  total_cents        integer NOT NULL DEFAULT 0,
  lines              jsonb NOT NULL,
  unmatched          jsonb NOT NULL DEFAULT '[]',   -- lines for products the POS does not know
  received_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_order_id)
);

CREATE TABLE ecommerce_sync_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        text NOT NULL,      -- pushed, pulled, created_online, imported, stock_overwritten, conflict, order, error
  product_id  uuid REFERENCES products(id) ON DELETE SET NULL,
  message     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ecommerce_sync_log_recent ON ecommerce_sync_log (tenant_id, id DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ecommerce_connections', 'ecommerce_links', 'ecommerce_orders', 'ecommerce_sync_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check CHECK (reason IN
  ('opening', 'sale', 'refund', 'received', 'count', 'damaged', 'lost', 'returned', 'other', 'transfer_out', 'transfer_in', 'online_order'));
