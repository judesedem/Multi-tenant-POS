-- F6 (docs/failure-analysis.md): every checkout used to number its receipt
-- with UPDATE tenants SET receipt_seq = receipt_seq + 1, which locks the
-- business's tenants row for the rest of the sale's transaction. Anything
-- else holding that row (a plan change waiting on the payment provider, the
-- renewal job) stopped every till of the business. Receipt numbers now come
-- from their own row per business.
CREATE TABLE receipt_counters (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  seq        integer NOT NULL DEFAULT 0
);
INSERT INTO receipt_counters (tenant_id, seq) SELECT id, receipt_seq FROM tenants;
ALTER TABLE receipt_counters ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receipt_counters
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- Zero-downtime releases: the previous version keeps incrementing
-- tenants.receipt_seq until it stops. Its increments are taken from the same
-- counter, so both versions hand out one sequence with no duplicates. Setting
-- the column to some other value (the demo seed does) moves the counter there.
CREATE FUNCTION receipt_seq_from_counter() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.receipt_seq = OLD.receipt_seq + 1 THEN
    INSERT INTO receipt_counters (tenant_id, seq) VALUES (NEW.id, 1)
      ON CONFLICT (tenant_id) DO UPDATE SET seq = receipt_counters.seq + 1
      RETURNING seq INTO NEW.receipt_seq;
  ELSE
    INSERT INTO receipt_counters (tenant_id, seq) VALUES (NEW.id, NEW.receipt_seq)
      ON CONFLICT (tenant_id) DO UPDATE SET seq = EXCLUDED.seq;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenants_receipt_seq BEFORE UPDATE OF receipt_seq ON tenants
  FOR EACH ROW WHEN (NEW.receipt_seq IS DISTINCT FROM OLD.receipt_seq) EXECUTE FUNCTION receipt_seq_from_counter();

-- Subscription charges carry an idempotency key, as a real payment provider
-- takes one: a charge retried after our commit failed returns the first one.
ALTER TABLE gateway_charges ADD COLUMN idempotency_key text UNIQUE;
