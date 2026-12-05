-- TE-02: the event-based sales ledger. Every sale, refund, payment outcome
-- and basket void becomes an event appended to one per-tenant, hash-chained
-- ledger. Events are written by database triggers in the same transaction as
-- the sale, so no code path can record a sale without its event; reports,
-- the audit trail, accounting and offline sync read the same sequence.
--
-- Events never change: the application role can only read them (through
-- row-level security); there is no UPDATE or DELETE. Each event carries the
-- hash of the one before it, so any later edit (even by a database owner)
-- breaks the chain and is found by the verification endpoint.

CREATE TABLE ledger_heads (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  last_seq   bigint NOT NULL DEFAULT 0,
  last_hash  text NOT NULL DEFAULT ''
);

CREATE TABLE sales_ledger (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  seq           bigint NOT NULL,
  event_type    text NOT NULL,
  sale_id       uuid,
  store_id      uuid,
  register_id   uuid,
  amount_cents  bigint NOT NULL DEFAULT 0,   -- effect on net sales (refunds negative)
  occurred_at   timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  payload       jsonb NOT NULL,
  prev_hash     text NOT NULL,
  hash          text NOT NULL,
  UNIQUE (tenant_id, seq)
);
CREATE INDEX sales_ledger_tenant_time ON sales_ledger (tenant_id, occurred_at);
CREATE INDEX sales_ledger_sale ON sales_ledger (sale_id);

ALTER TABLE sales_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_ledger USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

/** The hash of an event: chained to the previous one; jsonb text is canonical (sorted keys). */
CREATE FUNCTION ledger_hash(prev text, tenant uuid, seq bigint, event_type text, amount bigint, occurred timestamptz, payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', prev, tenant::text, seq::text, event_type, amount::text,
                                            to_char(occurred AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), payload::text), 'UTF8')), 'hex')
$$;

/** Appends one event. SECURITY DEFINER: the app role cannot write the ledger any other way. */
CREATE FUNCTION ledger_append(p_tenant uuid, p_type text, p_sale uuid, p_store uuid, p_register uuid,
                              p_amount bigint, p_occurred timestamptz, p_payload jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE h ledger_heads; n bigint; digest text;
BEGIN
  INSERT INTO ledger_heads (tenant_id) VALUES (p_tenant) ON CONFLICT DO NOTHING;
  SELECT * INTO h FROM ledger_heads WHERE tenant_id = p_tenant FOR UPDATE;  -- one writer per tenant: a gapless sequence
  n := h.last_seq + 1;
  digest := ledger_hash(h.last_hash, p_tenant, n, p_type, p_amount, p_occurred, p_payload);
  INSERT INTO sales_ledger (tenant_id, seq, event_type, sale_id, store_id, register_id, amount_cents, occurred_at, payload, prev_hash, hash)
  VALUES (p_tenant, n, p_type, p_sale, p_store, p_register, p_amount, p_occurred, p_payload, h.last_hash, digest);
  UPDATE ledger_heads SET last_seq = n, last_hash = digest WHERE tenant_id = p_tenant;
  RETURN n;
END $$;

/** A sale or refund as recorded, with its lines and payments (no personal data: customers by id only). */
CREATE FUNCTION ledger_sale_payload(s sales) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'receipt_no', s.receipt_no, 'kind', s.kind, 'original_sale_id', s.original_sale_id, 'shift_id', s.shift_id,
    'cashier_id', s.cashier_id, 'approved_by', s.approved_by, 'customer_id', s.customer_id, 'offline', s.offline,
    'idempotency_key', s.idempotency_key, 'subtotal_cents', s.subtotal_cents, 'discount_cents', s.discount_cents,
    'tax_cents', s.tax_cents, 'total_cents', s.total_cents,
    'lines', coalesce((SELECT jsonb_agg(jsonb_build_object('line_id', l.id, 'original_line_id', l.original_line_id, 'product_id', l.product_id,
                         'sku', l.sku, 'name', l.name, 'qty', l.qty, 'unit_price_cents', l.unit_price_cents, 'unit_cost_cents', l.unit_cost_cents,
                         'discount_cents', l.discount_cents, 'tax_name', l.tax_name, 'tax_rate', l.tax_rate, 'tax_inclusive', l.tax_inclusive,
                         'tax_cents', l.tax_cents, 'total_cents', l.total_cents, 'modifiers', l.modifiers) ORDER BY l.id)
                       FROM sale_lines l WHERE l.sale_id = s.id), '[]'::jsonb),
    'payments', coalesce((SELECT jsonb_agg(jsonb_build_object('payment_id', p.id, 'method', p.method, 'amount_cents', p.amount_cents,
                            'change_cents', p.change_cents, 'capture_status', p.capture_status) ORDER BY p.id)
                          FROM payments p WHERE p.sale_id = s.id), '[]'::jsonb))
$$;

-- A sale's event is written when its transaction commits (deferred), so it includes the lines and payments.
CREATE FUNCTION ledger_on_sale() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM ledger_append(NEW.tenant_id, CASE NEW.kind WHEN 'refund' THEN 'refund.completed' ELSE 'sale.completed' END,
                        NEW.id, NEW.store_id, NEW.register_id, NEW.total_cents, NEW.sold_at, ledger_sale_payload(NEW));
  RETURN NULL;
END $$;

CREATE FUNCTION ledger_on_payment() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s sales;
BEGIN
  SELECT * INTO s FROM sales WHERE id = NEW.sale_id;
  IF NEW.capture_status IS DISTINCT FROM OLD.capture_status AND NEW.capture_status IN ('captured', 'failed') THEN
    PERFORM ledger_append(NEW.tenant_id, 'payment.' || CASE NEW.capture_status WHEN 'captured' THEN 'captured' ELSE 'capture_failed' END,
      NEW.sale_id, s.store_id, s.register_id, 0, now(),
      jsonb_build_object('payment_id', NEW.id, 'method', NEW.method, 'amount_cents', NEW.amount_cents, 'error', NEW.capture_error));
  END IF;
  IF NEW.resolved_at IS NOT NULL AND OLD.resolved_at IS NULL THEN
    PERFORM ledger_append(NEW.tenant_id, 'payment.resolved', NEW.sale_id, s.store_id, s.register_id, 0, NEW.resolved_at,
      jsonb_build_object('payment_id', NEW.id, 'resolved_by', NEW.resolved_by, 'note', NEW.resolution_note));
  END IF;
  RETURN NULL;
END $$;

-- Existing sales enter the ledger in the order they were made, before the triggers start.
DO $$
DECLARE s sales;
BEGIN
  FOR s IN SELECT * FROM sales ORDER BY sold_at, created_at, id LOOP
    PERFORM ledger_append(s.tenant_id, CASE s.kind WHEN 'refund' THEN 'refund.completed' ELSE 'sale.completed' END,
                          s.id, s.store_id, s.register_id, s.total_cents, s.sold_at, ledger_sale_payload(s));
  END LOOP;
END $$;

CREATE CONSTRAINT TRIGGER sales_ledger_on_sale AFTER INSERT ON sales DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_on_sale();
CREATE TRIGGER sales_ledger_on_payment AFTER UPDATE OF capture_status, resolved_at ON payments
  FOR EACH ROW EXECUTE FUNCTION ledger_on_payment();

/** US-406 voids enter the ledger too: only for the caller's own tenant and register. */
CREATE FUNCTION ledger_record_void(p_register uuid, p_payload jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r registers;
BEGIN
  SELECT * INTO r FROM registers WHERE id = p_register AND tenant_id = current_tenant_id();
  IF current_tenant_id() IS NULL THEN RAISE EXCEPTION 'no tenant bound'; END IF;
  RETURN ledger_append(current_tenant_id(), 'basket.voided', NULL, r.store_id, r.id, 0, now(), p_payload);
END $$;

-- Only the triggers and the void wrapper may append; nobody may call the internals directly.
REVOKE ALL ON FUNCTION ledger_append(uuid, text, uuid, uuid, uuid, bigint, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION ledger_sale_payload(sales) FROM PUBLIC;
REVOKE ALL ON FUNCTION ledger_on_sale() FROM PUBLIC;
REVOKE ALL ON FUNCTION ledger_on_payment() FROM PUBLIC;

