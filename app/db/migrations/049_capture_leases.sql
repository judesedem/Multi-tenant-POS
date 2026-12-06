-- F5 (docs/failure-analysis.md): an offline card payment is claimed for
-- capture with a short lease, and the acquirer is called with no transaction
-- open, using the payment's id as the idempotency key. A capture whose result
-- was never recorded (the instance stopped) is retried with the same key once
-- the lease runs out, so the acquirer returns the first result instead of
-- charging the card again.
ALTER TABLE payments ADD COLUMN capture_lease_until timestamptz;
