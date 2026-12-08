-- US-505: a drawer difference larger than this is flagged.
ALTER TABLE tenants ADD COLUMN cash_variance_threshold_cents integer NOT NULL DEFAULT 0
  CHECK (cash_variance_threshold_cents >= 0);
