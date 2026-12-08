-- US-201: staff join through an emailed link, valid 7 days, and set their own
-- password. US-1103: which trial reminders a business has had.
CREATE TABLE staff_invites (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX staff_invites_user ON staff_invites (user_id);

ALTER TABLE tenants ADD COLUMN trial_reminders_sent integer[] NOT NULL DEFAULT '{}';
