-- US-1001: API keys for a business's own integrations. The key is shown once;
-- only its hash is stored. Each key carries a subset of permissions and its
-- own rate limit, and can be revoked at any time.

CREATE TABLE api_keys (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                   text NOT NULL,
  prefix                 text NOT NULL UNIQUE,      -- public part, shown in lists: tc_live_ab12cd34
  key_hash               text NOT NULL,             -- sha256 of the whole key
  permissions            text[] NOT NULL,
  rate_limit_per_minute  integer NOT NULL DEFAULT 120 CHECK (rate_limit_per_minute BETWEEN 1 AND 10000),
  created_by             uuid REFERENCES memberships(id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  last_used_at           timestamptz,
  revoked_at             timestamptz,
  revoked_by             uuid REFERENCES memberships(id)
);
CREATE INDEX api_keys_tenant ON api_keys (tenant_id, created_at DESC);

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
