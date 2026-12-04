-- US-1105: dunning. A failed subscription charge is retried on a schedule the
-- platform team sets, with a reminder to the business after each failure.
-- After the last retry fails the invoice is written off and the business is
-- suspended (US-105) until someone on the platform team reactivates it.

CREATE TABLE platform_settings (
  id                  boolean PRIMARY KEY DEFAULT true CHECK (id),
  dunning_retry_days  integer[] NOT NULL DEFAULT '{1,3,7}',   -- days after the first failure
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by          text NOT NULL DEFAULT ''
);
INSERT INTO platform_settings DEFAULT VALUES;

ALTER TABLE subscription_invoices
  ADD COLUMN attempts       integer NOT NULL DEFAULT 1,
  ADD COLUMN next_retry_at  timestamptz,
  ADD COLUMN last_error     text NOT NULL DEFAULT '',
  ADD COLUMN paid_at        timestamptz;
UPDATE subscription_invoices SET paid_at = created_at WHERE status = 'paid';
ALTER TABLE subscription_invoices
  ADD CONSTRAINT subscription_invoices_status CHECK (status IN ('paid', 'failed', 'uncollectible'));
CREATE INDEX subscription_invoices_dunning ON subscription_invoices (next_retry_at) WHERE status = 'failed';

ALTER TABLE tenants ADD COLUMN past_due_since timestamptz;
UPDATE tenants SET past_due_since = now() WHERE subscription_status = 'past_due';
