-- US-207: server-side sessions, so they can idle-lock, expire and be revoked.
-- US-206: TOTP two-factor authentication with recovery codes.

CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id     uuid REFERENCES tenants(id) ON DELETE CASCADE,
  member_id     uuid REFERENCES memberships(id) ON DELETE CASCADE,
  scope         text NOT NULL CHECK (scope IN ('tenant', 'platform')),
  method        text NOT NULL CHECK (method IN ('password', 'pin', 'email_link')),
  mfa           boolean NOT NULL DEFAULT false,
  user_agent    text NOT NULL DEFAULT '',
  ip            text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoked_reason text NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_member ON sessions (member_id) WHERE revoked_at IS NULL;

-- Minutes without activity before a device locks and needs a PIN or password.
ALTER TABLE tenants ADD COLUMN idle_lock_minutes integer NOT NULL DEFAULT 15
  CHECK (idle_lock_minutes BETWEEN 1 AND 720);
-- Owners and managers must use two-factor sign-in.
ALTER TABLE tenants ADD COLUMN require_mfa boolean NOT NULL DEFAULT false;

-- The TOTP secret is stored encrypted (AES-256-GCM, key derived from the
-- server secret). totp_last_step stops a code from being used twice.
ALTER TABLE users ADD COLUMN totp_secret_enc text;
ALTER TABLE users ADD COLUMN totp_pending_enc text;
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;
ALTER TABLE users ADD COLUMN totp_last_step bigint NOT NULL DEFAULT 0;

CREATE TABLE mfa_recovery_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_recovery_codes_user ON mfa_recovery_codes (user_id);
