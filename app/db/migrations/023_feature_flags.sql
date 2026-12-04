-- US-1304: feature flags, so features can be rolled out gradually. A flag is
-- on or off for a business by, in order: an override for that business, the
-- business's plan being in the flag's plan list, or the flag's default.
-- The app reads them on each request (briefly cached), so changes need no
-- redeploy.

CREATE TABLE feature_flags (
  key              text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  description      text NOT NULL DEFAULT '',
  default_enabled  boolean NOT NULL DEFAULT false,
  plan_codes       text[] NOT NULL DEFAULT '{}',   -- on for businesses on these plans
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       text NOT NULL DEFAULT ''
);

CREATE TABLE feature_flag_overrides (
  flag_key    text NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE ON UPDATE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  enabled     boolean NOT NULL,
  note        text NOT NULL DEFAULT '',
  set_by      text NOT NULL DEFAULT '',
  set_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (flag_key, tenant_id)
);

INSERT INTO feature_flags (key, description, default_enabled, plan_codes) VALUES
  ('table_service', 'Tables, split bills and kitchen tickets for restaurants and cafés', true, '{}'),
  ('mobile_money_requests', 'Send mobile money payment requests to the customer''s phone from the till', true, '{}'),
  ('public_api', 'API keys and the public REST API', true, '{}'),
  ('webhooks', 'Webhooks to the business''s own systems', true, '{}'),
  ('scheduled_reports', 'Report emails on a daily, weekly or monthly schedule (being rolled out)', false, '{enterprise}');
