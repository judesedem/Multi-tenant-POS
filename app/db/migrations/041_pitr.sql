-- US-1203: point-in-time recovery. The pitr sidecar records each base backup;
-- with the WAL archive they define the window the database can be restored to.
CREATE TABLE pitr_base_backups (
  label        text PRIMARY KEY,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL,
  size_bytes   bigint NOT NULL DEFAULT 0,
  deleted_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Rows written and then deleted by the restore test (ops/pitr/restore-test.sh)
-- to prove a deleted row can be brought back.
CREATE TABLE restore_test_markers (
  token       text PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now()
);
