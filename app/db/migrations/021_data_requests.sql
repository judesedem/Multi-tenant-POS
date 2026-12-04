-- US-1205: personal data requests from a business's customers (data
-- subjects): access (a copy of their data) and deletion (erasure). Each
-- request is logged with a 30-day deadline; completing a deletion
-- anonymises the customer everywhere their details are held.

CREATE TABLE data_requests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('access', 'deletion')),
  customer_id        uuid REFERENCES customers(id) ON DELETE SET NULL,
  subject_name       text NOT NULL,
  subject_contact    text NOT NULL DEFAULT '',
  channel            text NOT NULL DEFAULT 'in_store' CHECK (channel IN ('in_store', 'email', 'phone', 'letter', 'other')),
  status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'rejected')),
  identity_verified  boolean NOT NULL DEFAULT false,
  note               text NOT NULL DEFAULT '',
  received_at        timestamptz NOT NULL DEFAULT now(),
  due_at             timestamptz NOT NULL DEFAULT now() + interval '30 days',
  completed_at       timestamptz,
  completed_by       uuid REFERENCES memberships(id),
  outcome            jsonb NOT NULL DEFAULT '{}',
  export             jsonb,
  reminded_at        timestamptz,
  created_by         uuid REFERENCES memberships(id),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX data_requests_open ON data_requests (tenant_id, due_at) WHERE status = 'open';
ALTER TABLE data_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON data_requests
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

-- An erased customer keeps their row (so sales and points still add up) but
-- no longer has any contact details.
ALTER TABLE customers ADD COLUMN anonymised_at timestamptz;
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_check;
ALTER TABLE customers ADD CONSTRAINT customers_contact CHECK (phone_digits <> '' OR email <> '' OR anonymised_at IS NOT NULL);
