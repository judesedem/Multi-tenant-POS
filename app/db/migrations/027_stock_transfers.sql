-- US-606: stock transfers between stores. Dispatch takes stock out of the
-- sending store (it is then in transit: visible, but not sellable anywhere);
-- receiving adds what actually arrived to the receiving store. A shortfall
-- on arrival is recorded against the transfer.

ALTER TABLE tenants ADD COLUMN transfer_seq integer NOT NULL DEFAULT 0;

CREATE TABLE stock_transfers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  transfer_no     text NOT NULL,
  from_store_id   uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  to_store_id     uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_transit', 'received', 'cancelled')),
  note            text NOT NULL DEFAULT '',
  receive_note    text NOT NULL DEFAULT '',
  created_by      uuid REFERENCES memberships(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  dispatched_by   uuid REFERENCES memberships(id),
  dispatched_at   timestamptz,
  received_by     uuid REFERENCES memberships(id),
  received_at     timestamptz,
  cancelled_by    uuid REFERENCES memberships(id),
  cancelled_at    timestamptz,
  UNIQUE (tenant_id, transfer_no),
  CHECK (from_store_id <> to_store_id)
);
CREATE INDEX stock_transfers_status ON stock_transfers (tenant_id, status, created_at DESC);

CREATE TABLE stock_transfer_lines (
  id               bigserial PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  transfer_id      uuid NOT NULL REFERENCES stock_transfers(id) ON DELETE CASCADE,
  product_id       uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  qty_sent         integer NOT NULL CHECK (qty_sent > 0),
  qty_received     integer CHECK (qty_received >= 0 AND qty_received <= qty_sent),
  unit_cost_cents  integer NOT NULL DEFAULT 0,
  UNIQUE (transfer_id, product_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_transfers', 'stock_transfer_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
  END LOOP;
END $$;

ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check CHECK (reason IN
  ('opening', 'sale', 'refund', 'received', 'count', 'damaged', 'lost', 'returned', 'other', 'transfer_out', 'transfer_in'));
ALTER TABLE stock_movements ADD COLUMN transfer_id uuid REFERENCES stock_transfers(id) ON DELETE SET NULL;
