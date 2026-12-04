-- US-1404: data residency. Every business is pinned to a region when it is
-- created and can never be moved by the application. Its backups are written
-- only to storage in that region.

CREATE TABLE regions (
  code             text PRIMARY KEY CHECK (code ~ '^[a-z]{2}-[a-z]+$'),
  name             text NOT NULL,
  location         text NOT NULL,           -- where the database runs
  app_url          text NOT NULL,           -- the regional address of TillCloud
  backup_location  text NOT NULL,           -- object storage bucket, in the same region
  active           boolean NOT NULL DEFAULT true,
  sort_order       int NOT NULL DEFAULT 0
);
INSERT INTO regions (code, name, location, app_url, backup_location, sort_order) VALUES
  ('af-south', 'Africa', 'Cape Town, South Africa', 'https://af.tillcloud.app', 's3://tillcloud-backups-af-south-1', 1),
  ('eu-central', 'European Union', 'Frankfurt, Germany', 'https://eu.tillcloud.app', 's3://tillcloud-backups-eu-central-1', 2),
  ('us-east', 'United States', 'Virginia, USA', 'https://us.tillcloud.app', 's3://tillcloud-backups-us-east-1', 3);

ALTER TABLE tenants ADD COLUMN region_code text NOT NULL DEFAULT 'af-south' REFERENCES regions(code);

-- Pinned: nothing can change a business's region once it exists.
CREATE FUNCTION tenants_region_pinned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.region_code IS DISTINCT FROM OLD.region_code THEN
    RAISE EXCEPTION 'A business''s data region is fixed when it is created' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenants_region_pinned BEFORE UPDATE OF region_code ON tenants FOR EACH ROW EXECUTE FUNCTION tenants_region_pinned();

CREATE TABLE tenant_backups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  region_code   text NOT NULL REFERENCES regions(code),
  location      text NOT NULL,
  object_key    text NOT NULL,
  size_bytes    bigint NOT NULL DEFAULT 0,
  sha256        text NOT NULL DEFAULT '',
  row_count     int NOT NULL DEFAULT 0,
  status        text NOT NULL CHECK (status IN ('completed', 'failed', 'expired')),
  error         text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '30 days'
);
CREATE INDEX tenant_backups_tenant ON tenant_backups (tenant_id, created_at DESC);
ALTER TABLE tenant_backups ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_backups USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
