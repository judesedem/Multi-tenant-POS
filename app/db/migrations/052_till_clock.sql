-- F11 (docs/failure-analysis.md): a sale's time comes from the till's clock
-- when it was rung up offline. The server overrides it when it is not
-- believable (more than 5 minutes ahead, or older than 7 days); the till's
-- own time is now kept too, so the override can be checked. Each register's
-- clock offset, measured at every heartbeat, shows on the Registers page.
ALTER TABLE sales ADD COLUMN till_sold_at timestamptz;
ALTER TABLE registers ADD COLUMN clock_offset_ms integer;
ALTER TABLE registers ADD COLUMN clock_checked_at timestamptz;
