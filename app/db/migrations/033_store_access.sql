-- US-1401: a staff member can be limited to some stores. Enforced by the
-- database: each tenant transaction carries the member's stores in
-- app.store_ids (empty = all), and restrictive policies on every table that
-- belongs to a store hide and refuse rows of other stores. Reports, lists,
-- exports and the head-office view are all limited without any extra code.

ALTER TABLE memberships ADD COLUMN store_ids uuid[];   -- NULL: every store

CREATE FUNCTION current_store_ids() RETURNS uuid[] LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('app.store_ids', true), '')::uuid[] $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales', 'registers', 'stock_levels', 'stock_movements', 'stock_counts', 'purchase_orders',
                           'momo_requests', 'dining_tables', 'table_orders', 'kitchen_tickets', 'journal_postings'] LOOP
    EXECUTE format('CREATE POLICY store_scope ON %I AS RESTRICTIVE USING (current_store_ids() IS NULL OR store_id = ANY (current_store_ids())) '
                   'WITH CHECK (current_store_ids() IS NULL OR store_id = ANY (current_store_ids()))', t);
  END LOOP;
END $$;

-- A transfer is visible to both ends.
CREATE POLICY store_scope ON stock_transfers AS RESTRICTIVE
  USING (current_store_ids() IS NULL OR from_store_id = ANY (current_store_ids()) OR to_store_id = ANY (current_store_ids()))
  WITH CHECK (current_store_ids() IS NULL OR from_store_id = ANY (current_store_ids()) OR to_store_id = ANY (current_store_ids()));

-- Shifts and cash belong to a register, which belongs to a store.
CREATE POLICY store_scope ON shifts AS RESTRICTIVE
  USING (current_store_ids() IS NULL OR EXISTS (SELECT 1 FROM registers r WHERE r.id = shifts.register_id))
  WITH CHECK (current_store_ids() IS NULL OR EXISTS (SELECT 1 FROM registers r WHERE r.id = shifts.register_id));
