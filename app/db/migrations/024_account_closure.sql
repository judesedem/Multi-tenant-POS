-- US-106: an owner can close the business. Closing starts a 30-day recovery
-- window (owners can still sign in to export their data or reopen); after
-- it, the business and everything in it are permanently deleted.

ALTER TABLE tenants
  ADD COLUMN closed_at           timestamptz,
  ADD COLUMN closed_by           text NOT NULL DEFAULT '',
  ADD COLUMN closure_reason      text NOT NULL DEFAULT '',
  ADD COLUMN deletion_due_at     timestamptz,
  ADD COLUMN closure_reminded_at timestamptz;
CREATE INDEX tenants_deletion_due ON tenants (deletion_due_at) WHERE deletion_due_at IS NOT NULL;

-- What the platform keeps after deletion: that the account existed and when
-- it went, with no business data.
CREATE TABLE deleted_accounts (
  tenant_id   uuid PRIMARY KEY,
  slug        text NOT NULL,
  created_at  timestamptz NOT NULL,
  closed_at   timestamptz NOT NULL,
  deleted_at  timestamptz NOT NULL DEFAULT now()
);
