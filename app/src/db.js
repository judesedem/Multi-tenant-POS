import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from './config.js';

// Return bigint/numeric columns as JS numbers (amounts are integer cents and
// well within Number.MAX_SAFE_INTEGER; tax rates are small decimals).
pg.types.setTypeParser(20, (v) => Number(v));   // int8
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric
pg.types.setTypeParser(1082, (v) => v);         // date: keep 'YYYY-MM-DD', no timezone shift

// US-1202: TLS to the database when DB_SSL is set (verify-full checks the certificate).
// F2 (docs/failure-analysis.md): every pool has limits, so a busy pool or a stuck
// query becomes a quick, retryable error instead of a request that waits forever.
//  - connectionTimeoutMillis: how long a request waits for a free connection;
//  - statement_timeout: the longest any one statement may run;
//  - idle_in_transaction_session_timeout: a transaction left open (code waiting
//    on something else while holding locks) is ended by the server.
const base = { host: config.db.host, port: config.db.port, database: config.db.database, ssl: config.db.ssl, ...config.db.limits.request };
const owner = { user: config.db.ownerUser, password: config.db.ownerPassword };

// Privileged pool for requests: bypasses row-level security. Used only for
// sign-in and session checks, idempotency keys, sign-up and the platform console.
// Never for tenant data.
const requestAdminPool = new pg.Pool({ ...base, ...owner, max: config.db.pools.admin });

// Privileged pool for background jobs (webhooks, captures, renewals, backups...).
// Kept apart so jobs waiting on slow outside services can never take the
// connections that sign-in and checkout need.
export const jobPool = new pg.Pool({ ...base, ...owner, ...config.db.limits.job, max: config.db.pools.job });

// Application pool: connects as pos_app, which is subject to row-level security.
const app = { user: config.db.appUser, password: config.db.appPassword };
export const appPool = new pg.Pool({ ...base, ...app, max: config.db.pools.app });
// Jobs that work inside one business (accounting, online store sync, scheduled
// reports, backups) get their own few RLS connections too.
const jobAppPool = new pg.Pool({ ...base, ...app, ...config.db.limits.job, max: config.db.pools.jobApp });

// An idle connection that fails (the database restarted, a network blip) is
// reported on its pool; with no listener Node would crash the process.
for (const [name, pool] of [['admin', requestAdminPool], ['job', jobPool], ['app', appPool], ['job app', jobAppPool]]) {
  pool.on('error', (err) => console.error(`[db] idle ${name} connection failed: ${err.message}`));
}

// Code run by a background job uses the job pool for privileged queries;
// everything else uses the request pool. Callers keep using `adminPool`.
const jobContext = new AsyncLocalStorage();
const privileged = () => (jobContext.getStore() ? jobPool : requestAdminPool);

/** Runs fn as a background job: its privileged queries go to the job pool. */
export function runAsJob(fn) {
  return jobContext.run(true, fn);
}

/** The privileged pool: the job pool inside runAsJob, else the request pool. */
export const adminPool = {
  query: (...args) => privileged().query(...args),
  connect: (...args) => privileged().connect(...args),
  end: () => Promise.all([requestAdminPool.end(), jobPool.end()]),
  get totalCount() { return privileged().totalCount; },
  get idleCount() { return privileged().idleCount; },
  get waitingCount() { return privileged().waitingCount; },
};

/** True for errors that mean the database is busy, not that the request is wrong. */
export function isDatabaseBusy(err) {
  return /timeout exceeded when trying to connect/i.test(err?.message || '')
    || err?.code === '57014' // statement_timeout
    || err?.code === '25P03' // idle_in_transaction_session_timeout
    || err?.code === '53300'; // too many connections
}

/**
 * Run fn(client) inside a transaction bound to one tenant. Every query in fn
 * can only see and write rows of that tenant, enforced by PostgreSQL RLS.
 */
export async function withTenant(tenantId, fn, { storeIds = null, retries = 0, retryOn = null } = {}) {
  if (!tenantId) throw new Error('withTenant requires a tenant id');
  // F9: a transaction PostgreSQL ended as a deadlock victim (40P01) or for a
  // serialization failure (40001) did nothing; it can run again. Opt-in: only
  // for work with no side effects outside the database.
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTenantOnce(tenantId, fn, storeIds);
    } catch (err) {
      const retryable = err?.code === '40P01' || err?.code === '40001' || Boolean(retryOn?.(err));
      if (!retryable || attempt >= retries) throw err;
      await new Promise((r) => { setTimeout(r, 20 + Math.random() * 80 * (attempt + 1)); });
    }
  }
}

async function withTenantOnce(tenantId, fn, storeIds) {
  const client = await (jobContext.getStore() ? jobAppPool : appPool).connect();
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
  await Promise.all([requestAdminPool.end(), jobPool.end(), appPool.end(), jobAppPool.end()]);
}
