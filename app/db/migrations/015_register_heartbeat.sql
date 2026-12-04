-- US-904: register heartbeats and silence alerts. Each till reports in every
-- minute; a register with an open shift that goes quiet for longer than the
-- business allows (default 30 minutes) alerts its managers once.

ALTER TABLE registers ADD COLUMN last_seen_at timestamptz;
ALTER TABLE registers ADD COLUMN last_seen_by uuid REFERENCES memberships(id);
ALTER TABLE registers ADD COLUMN queued_sales integer NOT NULL DEFAULT 0;   -- offline sales waiting on the device
ALTER TABLE registers ADD COLUMN app_version text NOT NULL DEFAULT '';
ALTER TABLE registers ADD COLUMN silence_alerted_at timestamptz;            -- set while an alert is outstanding

ALTER TABLE tenants ADD COLUMN register_silence_minutes integer NOT NULL DEFAULT 30
  CHECK (register_silence_minutes BETWEEN 5 AND 1440);
