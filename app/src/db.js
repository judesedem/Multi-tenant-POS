import pg from 'pg';
import { config } from './config.js';

// Return bigint/numeric columns as JS numbers (amounts are integer cents and
// well within Number.MAX_SAFE_INTEGER; tax rates are small decimals).
pg.types.setTypeParser(20, (v) => Number(v));   // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric
pg.types.setTypeParser(1082, (v) => v);         // date: keep 'YYYY-MM-DD', no timezone shift

// US-1202: TLS to the database when DB_SSL is set (verify-full checks the certificate).
const base = { host: config.db.host, port: config.db.port, database: config.db.database, max: 10, ssl: config.db.ssl };

// Privileged pool: bypasses row-level security. Used only for sign-up, login,
// migrations, seeding and the platform-admin console. Never for tenant requests.
export const adminPool = new pg.Pool({ ...base, user: config.db.ownerUser, password: config.db.ownerPassword });

// Application pool: connects as pos_app, which is subject to row-level security.
export const appPool = new pg.Pool({ ...base, user: config.db.appUser, password: config.db.appPassword, max: 20 });

/**
 * Run fn(client) inside a transaction bound to one tenant. Every query in fn
 * can only see and write rows of that tenant, enforced by PostgreSQL RLS.
 */
export async function withTenant(tenantId, fn, { storeIds = null } = {}) {
  if (!tenantId) throw new Error('withTenant requires a tenant id');
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    // US-1401: a member limited to some stores only sees and changes those stores' rows.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.store_ids', $2, true)",
      [tenantId, storeIds?.length ? `{${storeIds.join(',')}}` : '']);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Run fn(client) in a transaction on the privileged pool. */
export async function withAdmin(fn) {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closePools() {
  await Promise.all([adminPool.end(), appPool.end()]);
}
