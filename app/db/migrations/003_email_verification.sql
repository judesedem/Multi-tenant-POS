-- US-101: an owner who signs up must confirm their email before first login.
-- Existing users and people added by an owner (who hands over the temporary
-- password in person) count as verified, so the column defaults to now();
-- self-serve sign-up inserts NULL explicitly.
ALTER TABLE users ADD COLUMN email_verified_at timestamptz DEFAULT now();

CREATE TABLE email_verifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_verifications_user ON email_verifications (user_id);
