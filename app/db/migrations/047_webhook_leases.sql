-- F1 (docs/failure-analysis.md): webhook deliveries are claimed with a short
-- lease and sent with no transaction open. A delivery whose lease ran out (the
-- instance stopped mid-send) is picked up again by the next run.
ALTER TABLE webhook_deliveries ADD COLUMN lease_until timestamptz;
