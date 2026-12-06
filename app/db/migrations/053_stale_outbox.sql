-- F12 (docs/failure-analysis.md): offline sales exist only on the till until
-- they sync. A till that keeps reporting in but has had sales waiting for over
-- an hour has a sync that is stuck (refused sales, a bad session, a storage
-- problem); managers are emailed once, and the Registers page shows since when.
ALTER TABLE registers ADD COLUMN queued_since timestamptz;
ALTER TABLE registers ADD COLUMN queue_alerted_at timestamptz;
