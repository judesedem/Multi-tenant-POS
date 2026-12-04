-- US-903: card payments taken while the till was offline. They are stored as
-- pending and captured once the card gateway can be reached. The business
-- chooses the largest card sale it accepts offline (0 = cards need a connection).

ALTER TABLE tenants ADD COLUMN offline_card_limit_cents integer NOT NULL DEFAULT 0 CHECK (offline_card_limit_cents >= 0);

ALTER TABLE payments ADD COLUMN capture_status text NOT NULL DEFAULT 'captured'
  CHECK (capture_status IN ('captured', 'pending', 'failed'));
ALTER TABLE payments ADD COLUMN capture_error text NOT NULL DEFAULT '';
ALTER TABLE payments ADD COLUMN capture_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN captured_at timestamptz;
-- A failed capture is followed up (customer paid another way, written off…).
ALTER TABLE payments ADD COLUMN resolved_at timestamptz;
ALTER TABLE payments ADD COLUMN resolved_by uuid REFERENCES memberships(id);
ALTER TABLE payments ADD COLUMN resolution_note text NOT NULL DEFAULT '';
CREATE INDEX payments_capture ON payments (capture_status) WHERE capture_status <> 'captured';
