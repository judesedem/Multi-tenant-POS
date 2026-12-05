-- TE-02 (with the sales ledger, 043).
-- A recorded sale's money and time never change in the application: mistakes
-- are corrected with a refund, which is its own event. (Only the database
-- owner can edit, and the ledger's verification then reports the difference.)
CREATE FUNCTION sales_recorded_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A recorded sale cannot be changed; record a refund instead' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER sales_recorded_immutable BEFORE UPDATE OF tenant_id, store_id, register_id, kind, receipt_no, sold_at,
    subtotal_cents, discount_cents, tax_cents, total_cents ON sales
  FOR EACH ROW WHEN (current_user = 'pos_app') EXECUTE FUNCTION sales_recorded_immutable();
CREATE TRIGGER sale_lines_recorded_immutable BEFORE UPDATE OF sale_id, product_id, qty, unit_price_cents, discount_cents, tax_cents, total_cents ON sale_lines
  FOR EACH ROW WHEN (current_user = 'pos_app') EXECUTE FUNCTION sales_recorded_immutable();
CREATE TRIGGER payments_recorded_immutable BEFORE UPDATE OF sale_id, method, amount_cents, change_cents ON payments
  FOR EACH ROW WHEN (current_user = 'pos_app') EXECUTE FUNCTION sales_recorded_immutable();
