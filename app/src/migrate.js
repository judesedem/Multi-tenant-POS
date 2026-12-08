// Applies SQL migrations in db/migrations in filename order, then makes sure
// the RLS-restricted application role exists with the right grants.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db', 'migrations');

async function connectWithRetry() {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({
      host: config.db.host, port: config.db.port, database: config.db.database,
      user: config.db.ownerUser, password: config.db.ownerPassword, ssl: config.db.ssl,
    });
    try {
      await client.connect();
      return client;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(`[migrate] database not ready (${err.code || err.message}), retrying...`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

export async function migrate() {
  const client = await connectWithRetry();
  try {
    // US-905: during a release two instances may start at once; one migrates at a time.
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await fs.readFile(path.join(dir, file), 'utf8');
      console.log(`[migrate] applying ${file}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }

    // Application role: may log in, is NOT a superuser and does NOT own the
    // tables, so row-level security always applies to it.
    const role = config.db.appUser;
    const exists = (await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount > 0;
    const pw = client.escapeLiteral(config.db.appPassword);
    await client.query(exists
      ? `ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${pw}`
      : `CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${pw}`);
    await client.query(`
      GRANT USAGE ON SCHEMA public TO ${role};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role};
      REVOKE ALL ON schema_migrations, idempotency_keys, job_leases, ledger_heads, feature_flag_overrides, pitr_base_backups, restore_test_markers, tenant_request_metrics, error_events, compliance_attestations, sso_logins, password_resets, email_verifications, staff_invites, sessions, mfa_recovery_codes, gateway_charges, saas_metrics_daily, impersonations, impersonation_actions, deleted_accounts FROM ${role};
      REVOKE INSERT, UPDATE, DELETE ON regions, tenant_backups, plans, users, platform_settings, feature_flags, help_articles FROM ${role};
      REVOKE INSERT, UPDATE, DELETE ON sales_ledger FROM ${role};
      REVOKE UPDATE, DELETE ON audit_log, store_override_events, stock_movements, loyalty_ledger, customer_consent_events, momo_webhook_events, settlement_batches FROM ${role};
      REVOKE INSERT, DELETE ON tenants FROM ${role};
    `);
    console.log('[migrate] up to date');
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate().catch((err) => {
    console.error('[migrate] failed:', err.message);
    process.exit(1);
  });
}
