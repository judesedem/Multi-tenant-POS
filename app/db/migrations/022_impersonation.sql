-- US-1302: support agents (platform admins) can sign in as a business's
-- user to reproduce a problem. It needs a reason, lasts a fixed time, the
-- business's owners are told, and every request made is recorded.

CREATE TABLE impersonations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_user_id  uuid NOT NULL REFERENCES users(id),
  admin_name     text NOT NULL,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id      uuid NOT NULL REFERENCES memberships(id) ON DELETE CASCADE,
  member_name    text NOT NULL,
  reason         text NOT NULL CHECK (length(reason) >= 10),
  started_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  ended_at       timestamptz,
  ended_reason   text NOT NULL DEFAULT ''
);
CREATE INDEX impersonations_recent ON impersonations (started_at DESC);
CREATE INDEX impersonations_tenant ON impersonations (tenant_id, started_at DESC);

-- Every request made during an impersonation, reads included.
CREATE TABLE impersonation_actions (
  id                bigserial PRIMARY KEY,
  impersonation_id  uuid NOT NULL REFERENCES impersonations(id) ON DELETE CASCADE,
  method            text NOT NULL,
  path              text NOT NULL,
  status            integer NOT NULL,
  at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX impersonation_actions_by ON impersonation_actions (impersonation_id, at);

ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_method_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_method_check CHECK (method IN ('password', 'pin', 'email_link', 'impersonation'));
ALTER TABLE sessions ADD COLUMN impersonation_id uuid REFERENCES impersonations(id) ON DELETE CASCADE;

-- Changes made during an impersonation are marked in the business's audit log.
ALTER TABLE audit_log ADD COLUMN impersonation_id uuid;
