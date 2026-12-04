-- Password reset by email. Only a SHA-256 hash of each token is stored, so a
-- database leak does not expose working reset links. Tokens are single use
-- and short lived. The RLS-restricted app role gets no access (see migrate.js).
CREATE TABLE password_resets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_resets_user ON password_resets (user_id);

-- Sessions issued before this time are rejected, so a reset signs out every
-- device that was using the old password.
ALTER TABLE users ADD COLUMN password_changed_at timestamptz;
