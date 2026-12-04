# Encryption in transit and at rest (US-1202)

## In transit

| Hop | Protection | Where |
|---|---|---|
| Browser / till → proxy | TLS 1.2 or 1.3 only, ECDHE + AES-GCM / ChaCha20 ciphers, HTTP → HTTPS redirect | `deploy/nginx/default.conf` |
| Browser memory of the above | `Strict-Transport-Security: max-age=31536000; includeSubDomains` on every HTTPS response | `app/src/server.js` (`TRUST_PROXY=1`, `FORCE_HTTPS=1`) |
| App → PostgreSQL | TLS 1.2+ (`ssl_min_protocol_version`), server certificate verified against our CA (`DB_SSL=verify-full`); `pg_hba.conf` accepts network connections over TLS only | `docker-compose.yml`, `deploy/docker-compose.bluegreen.yml`, `app/src/config.js` |
| App → identity providers, webhooks | HTTPS required for outbound URLs (`sso.js`, `webhooks.js`) | |

Load-balancer health checks (`/api/health`, `/api/ready`) stay on HTTP inside the private network.

## At rest

| Data | Protection |
|---|---|
| Database volume | Encrypted by the platform's block storage (AWS EBS / GCP PD / Azure managed disks encryption with a KMS key, or LUKS on own hardware). Required for every production region. |
| Backups | Envelope encryption in the app before upload: a random AES-256-GCM data key per backup, wrapped by the backup master key (`BACKUP_ENCRYPTION_KEY`). Storage only ever holds ciphertext; tampering fails the GCM tag and the SHA-256 checksum. `tenant_backups.key_id` names the master key. |
| Sensitive columns | TOTP secrets and SSO client secrets are encrypted with AES-256-GCM (`mfa.js`); passwords and PINs are bcrypt hashes; API keys and email link tokens are stored as SHA-256 hashes; session tokens are signed and never stored. Card numbers are never stored (US-1204). |

## Secrets

Every secret (`DB_OWNER_PASSWORD`, `DB_APP_PASSWORD`, `JWT_SECRET`, `BACKUP_ENCRYPTION_KEY`) is read from `NAME_FILE`, a file mounted by the secret manager (HashiCorp Vault Agent, AWS Secrets Manager / GCP Secret Manager CSI driver, Kubernetes or Docker secrets). With `SECRETS_REQUIRE_FILES=1`, as in production, the app refuses to start if a secret comes from an environment variable, is missing, or is still an example value. Plain environment variables are for local development only.

Rotating the backup master key: put the new key in the vault and re-wrap the `wrapped_key` of kept backups; backups themselves are not re-encrypted.

## Checking

Platform console → Compliance → Encryption shows, checked live: HTTPS enforcement, the database connection's TLS version and cipher, encrypted and unencrypted backups, the backup key's source, and where each secret came from, with warnings for anything not as above.
