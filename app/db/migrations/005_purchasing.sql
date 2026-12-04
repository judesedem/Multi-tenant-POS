-- US-604: suppliers, purchase orders and receiving stock against them.

CREATE TABLE suppliers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  contact_name  text NOT NULL DEFAULT '',
  email         text NOT NULL DEFAULT '',
  phone         text NOT NULL DEFAULT '',
  notes         text NOT NULL DEFAULT '',
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

ALTER TABLE tenants ADD COLUMN po_seq integer NOT NULL DEFAULT 0;

-- Lifecycle: draft -> sent -> partially_received -> received, and a sent or
-- partially received order can be closed when the rest will not arrive.
CREATE TABLE purchase_orders (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  po_number    text NOT NULL,
  supplier_id  uuid NOT NULL REFERENCES suppliers(id),
  store_id     uuid NOT NULL REFERENCES stores(id),
  status       text NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft', 'sent', 'partially_received', 'received', 'closed')),
  expected_on  date,
  note         text NOT NULL DEFAULT '',
  created_by   uuid REFERENCES memberships(id),
  sent_at      timestamptz,
  received_at  timestamptz,
  closed_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, po_number)
);
CREATE INDEX purchase_orders_status ON purchase_orders (tenant_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id       uuid NOT NULL REFERENCES products(id),
  qty_ordered      integer NOT NULL CHECK (qty_ordered > 0),
  qty_received     integer NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  unit_cost_cents  integer NOT NULL CHECK (unit_cost_cents >= 0),
  UNIQUE (purchase_order_id, product_id)
);

-- Stock received against an order points back to it.
ALTER TABLE stock_movements ADD COLUMN purchase_order_id uuid REFERENCES purchase_orders(id) ON DELETE SET NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'purchase_orders', 'purchase_order_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
