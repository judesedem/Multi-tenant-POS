-- US-107: a business can serve TillCloud from its own domain, e.g.
-- pos.mybusiness.com. Ownership is proved with a DNS TXT record; once
-- verified, a TLS certificate is issued automatically (ACME, simulated) and
-- renewed before it expires.

CREATE TABLE custom_domains (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  domain              text NOT NULL UNIQUE,          -- one business per domain, across the platform
  verification_token  text NOT NULL,
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed')),
  last_checked_at     timestamptz,
  check_error         text NOT NULL DEFAULT '',
  verified_at         timestamptz,
  cert_status         text NOT NULL DEFAULT 'none' CHECK (cert_status IN ('none', 'issuing', 'issued', 'failed')),
  cert_issued_at      timestamptz,
  cert_expires_at     timestamptz,
  cert_error          text NOT NULL DEFAULT '',
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX custom_domains_tenant ON custom_domains (tenant_id);

ALTER TABLE custom_domains ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_domains USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());

INSERT INTO feature_flags (key, description, default_enabled, plan_codes) VALUES
  ('custom_domains', 'Serve TillCloud from the business''s own domain, with automatic TLS', false, '{growth,enterprise}');
