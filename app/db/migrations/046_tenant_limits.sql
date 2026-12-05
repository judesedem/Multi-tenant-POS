-- TE-04: each business gets its share of the platform, by plan, so one busy
-- business cannot slow the others (noisy neighbour): a request rate (token
-- bucket: a burst of a quarter of a minute's allowance, refilled steadily)
-- and a cap on requests in progress at once.
ALTER TABLE plans
  ADD COLUMN api_requests_per_minute integer NOT NULL DEFAULT 600,
  ADD COLUMN api_max_concurrent integer NOT NULL DEFAULT 10;
UPDATE plans SET api_requests_per_minute = 600, api_max_concurrent = 10 WHERE code = 'starter';
UPDATE plans SET api_requests_per_minute = 1800, api_max_concurrent = 30 WHERE code = 'growth';
UPDATE plans SET api_requests_per_minute = 6000, api_max_concurrent = 80 WHERE code = 'enterprise';
