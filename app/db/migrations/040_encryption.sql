-- US-1202: backups are encrypted (envelope encryption). The data key is kept
-- only wrapped by the vault-held master key; key_id names that master key.
ALTER TABLE tenant_backups
  ADD COLUMN encryption text,
  ADD COLUMN key_id text,
  ADD COLUMN wrapped_key text;
