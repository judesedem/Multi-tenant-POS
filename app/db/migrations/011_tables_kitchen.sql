-- US-409: table service. Tables per store, one open order per table, items
-- grouped into courses, and kitchen tickets created when a course is fired
-- (sent to the kitchen). Paying the bill turns the order into a normal sale.

CREATE TABLE dining_tables (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  name        text NOT NULL,
  area        text NOT NULL DEFAULT '',        -- e.g. Inside, Patio
  seats       integer NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 100),
  sort_order  integer NOT NULL DEFAULT 0,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dining_tables_name ON dining_tables (store_id, lower(name)) WHERE active;

CREATE TABLE table_orders (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id),
  table_id    uuid NOT NULL REFERENCES dining_tables(id),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'cancelled')),
  guests      integer NOT NULL DEFAULT 1 CHECK (guests BETWEEN 1 AND 100),
  note        text NOT NULL DEFAULT '',
  opened_by   uuid REFERENCES memberships(id),
  opened_at   timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  sale_id     uuid REFERENCES sales(id) ON DELETE SET NULL
);
-- One open order per table.
CREATE UNIQUE INDEX table_orders_open ON table_orders (table_id) WHERE status = 'open';
CREATE INDEX table_orders_store ON table_orders (store_id, status);

CREATE TABLE table_order_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  order_id      uuid NOT NULL REFERENCES table_orders(id) ON DELETE CASCADE,
  product_id    uuid NOT NULL REFERENCES products(id),
  name          text NOT NULL,
  qty           integer NOT NULL CHECK (qty BETWEEN 1 AND 1000),
  modifier_ids  jsonb NOT NULL DEFAULT '[]',
  modifiers     jsonb NOT NULL DEFAULT '[]',     -- names, for the kitchen
  note          text NOT NULL DEFAULT '',        -- "no onions"
  course        integer NOT NULL DEFAULT 1 CHECK (course BETWEEN 1 AND 9),
  -- held: not sent yet; fired: sent to the kitchen; ready; served; void
  status        text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'fired', 'ready', 'served', 'void')),
  ticket_id     uuid,
  added_by      uuid REFERENCES memberships(id),
  void_reason   text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX table_order_items_order ON table_order_items (order_id);

-- What the kitchen sees: one ticket each time items are fired.
CREATE TABLE kitchen_tickets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  store_id    uuid NOT NULL REFERENCES stores(id),
  order_id    uuid NOT NULL REFERENCES table_orders(id) ON DELETE CASCADE,
  number      integer NOT NULL,                -- short number to call out
  course      integer NOT NULL,
  status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'done')),
  fired_by    uuid REFERENCES memberships(id),
  fired_at    timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz
);
CREATE INDEX kitchen_tickets_store ON kitchen_tickets (store_id, status, fired_at);
ALTER TABLE table_order_items ADD CONSTRAINT table_order_items_ticket FOREIGN KEY (ticket_id) REFERENCES kitchen_tickets(id) ON DELETE SET NULL;

ALTER TABLE tenants ADD COLUMN ticket_seq integer NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN table_order_id uuid REFERENCES table_orders(id) ON DELETE SET NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dining_tables', 'table_orders', 'table_order_items', 'kitchen_tickets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())',
      t);
  END LOOP;
END $$;
