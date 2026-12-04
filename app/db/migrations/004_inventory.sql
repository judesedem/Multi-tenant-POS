-- EP-06 inventory basics: stock per store and variant (US-601), adjustments
-- with reasons (US-602), reorder points for low-stock alerts (US-603).

-- US-601: selling below zero is refused unless the business turns this on.
ALTER TABLE tenants ADD COLUMN allow_negative_stock boolean NOT NULL DEFAULT false;

-- Products that existed before stock tracking keep selling as before; the
-- owner switches tracking on per product. New products track stock by default.
ALTER TABLE products ADD COLUMN track_stock boolean NOT NULL DEFAULT false;
ALTER TABLE products ALTER COLUMN track_stock SET DEFAULT true;
ALTER TABLE products ADD COLUMN reorder_point integer CHECK (reorder_point >= 0);
ALTER TABLE products ADD COLUMN reorder_qty integer CHECK (reorder_qty > 0);

-- Current quantity on hand. Kept in step with stock_movements in the same
-- transaction; the movements are the history, this is the fast lookup.
CREATE TABLE stock_levels (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty         integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, store_id, product_id)
);

-- Every change to stock, append-only (the app role cannot update or delete).
CREATE TABLE stock_movements (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  product_id  uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  change      integer NOT NULL CHECK (change <> 0),
  qty_after   integer NOT NULL,
  reason      text NOT NULL CHECK (reason IN
                ('opening', 'sale', 'refund', 'received', 'count', 'damaged', 'lost', 'returned', 'other')),
  note        text NOT NULL DEFAULT '',
  sale_id     uuid REFERENCES sales(id) ON DELETE SET NULL,
  member_id   uuid REFERENCES memberships(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_product ON stock_movements (tenant_id, product_id, store_id, created_at DESC);

ALTER TABLE stock_levels ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_levels
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_movements
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
