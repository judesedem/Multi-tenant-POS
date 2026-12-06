-- F4 (docs/failure-analysis.md): a background job that must run in one place
-- at a time (refunds, reconciliation, backups, online store sync...) holds a
-- short lease here while it runs. Every app instance schedules every job;
-- during a blue/green release both colours do. The lease decides which one
-- runs. A lease is renewed while the job runs, so one left by an instance
-- that stopped lapses within a couple of minutes. Platform-level: no
-- tenant_id, and closed to the application role (src/migrate.js).
CREATE TABLE job_leases (
  name         text PRIMARY KEY,
  holder       text NOT NULL,
  lease_until  timestamptz NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  last_error   text NOT NULL DEFAULT ''
);
