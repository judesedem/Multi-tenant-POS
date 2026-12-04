-- US-1005: what each register has connected (through the hardware helper),
-- so support can see a till's printer, drawer and display without asking.
ALTER TABLE registers
  ADD COLUMN hardware jsonb,
  ADD COLUMN hardware_reported_at timestamptz;
