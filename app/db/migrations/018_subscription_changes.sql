-- US-1104: plan changes with proration, cancellation at period end, and
-- renewals. A subscription has a current billing period; changing plan part
-- way through charges (upgrade) or credits (downgrade) the difference for the
-- days left. Credit is used up by later invoices.

ALTER TABLE tenants
  ADD COLUMN current_period_start  timestamptz,
  ADD COLUMN current_period_end    timestamptz,
  ADD COLUMN cancel_at_period_end  boolean NOT NULL DEFAULT false,
  ADD COLUMN canceled_at           timestamptz,
  ADD COLUMN account_credit_cents  integer NOT NULL DEFAULT 0 CHECK (account_credit_cents >= 0);

ALTER TABLE subscription_invoices
  ADD COLUMN kind                  text NOT NULL DEFAULT 'renewal'
                                   CHECK (kind IN ('new', 'renewal', 'proration')),
  ADD COLUMN lines                 jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN subtotal_cents        integer,
  ADD COLUMN credit_applied_cents  integer NOT NULL DEFAULT 0;
UPDATE subscription_invoices SET subtotal_cents = amount_cents WHERE subtotal_cents IS NULL;
ALTER TABLE subscription_invoices ALTER COLUMN subtotal_cents SET NOT NULL;

-- Businesses already paying: their current period is their latest invoice's.
UPDATE tenants t SET current_period_start = i.period_start, current_period_end = i.period_end
  FROM (SELECT DISTINCT ON (tenant_id) tenant_id, period_start, period_end
          FROM subscription_invoices ORDER BY tenant_id, period_start DESC) i
 WHERE i.tenant_id = t.id AND t.subscription_status IN ('active', 'past_due');
