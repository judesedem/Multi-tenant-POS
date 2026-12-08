// TE-05: load test of checkout at 10x expected peak.
//
// Run against a live server (the real process, over HTTP), normally from
// inside the app container:  ./build.sh loadtest  [--quick]
//
// Expected peak (docs/load-testing.md): 50 businesses, 2 registers each, every
// register ringing one sale a minute in the busiest hour. The test runs
// MULTIPLIER (10) times that rate, open-loop: sales start on a fixed schedule
// whether or not earlier ones have finished, so a slow server shows up as
// latency instead of quietly lowering the load (no coordinated omission).
//
// Each simulated register refreshes its catalogue now and then and posts the
// sale with a payment, exactly as the till does. The run fails (exit 1) if the
// error rate or the latency percentiles break the thresholds below. The load
// tenants are deleted at the end.
//
// Each till rings one unmeasured sale first (cold connections and caches are
// not what is being tested). Even the quick run lasts a minute: with 20 seconds
// (67 sales) p95 was the 4th slowest sale, so one stall of about a second on a
// shared CI machine failed it. The slowest sales are listed with when they
// started, to tell a one-off stall from slowness throughout.
import crypto from 'node:crypto';
import { adminPool, closePools } from '../src/db.js';

const quick = process.argv.includes('--quick');
const env = (name, fallback) => Number(process.env[name] || fallback);
const opts = {
  base: (process.env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, ''),
  tenants: env('LOAD_TENANTS', quick ? 10 : 50),
  registers: env('LOAD_REGISTERS', 2),
  peakPerRegisterPerMin: env('LOAD_PEAK_SALES_PER_REGISTER_MIN', 1),
  multiplier: env('LOAD_MULTIPLIER', 10),
  seconds: env('LOAD_SECONDS', 60),
  catalogEvery: env('LOAD_CATALOG_EVERY', 10),
};
const thresholds = {
  errorRate: env('LOAD_MAX_ERROR_RATE', 0.01),
  p95: env('LOAD_MAX_P95_MS', 800),
  p99: env('LOAD_MAX_P99_MS', 2000),
  // The 20-second checkout target covers the cashier too; the server's share
  // of it is the slowest sale, which must stay well inside it.
  max: env('LOAD_MAX_MS', 5000),
  throughput: 0.95,
};

const run = crypto.randomBytes(3).toString('hex');
const prefix = `load-${run}`;

async function api(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${opts.base}/api${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(method !== 'GET' ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function must(r, status, what) {
  if (r.status !== status) throw new Error(`${what}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

/** One business: signed up through the API, with registers, products and open shifts. */
async function setupTenant(i) {
  const slug = `${prefix}-${i}`;
  const email = `owner-${slug}@example.test`;
  const signup = must(await api('/auth/signup', { method: 'POST', body: {
    business_name: `Load ${slug}`, slug, email, password: 'password123', owner_name: 'Owner',
    currency: 'GHS', timezone: 'Africa/Accra', tax_name: 'VAT', tax_rate: 15, owner_pin: '9999',
  } }), 201, 'signup');
  // Email verification is out of scope here: confirm the address directly.
  await adminPool.query('UPDATE users SET email_verified_at = now() WHERE email = $1', [email]);
  const { token } = must(await api('/auth/login', { method: 'POST', body: { email, password: 'password123' } }), 200, 'login');
  const me = must(await api('/auth/me', { token }), 200, 'me');
  const tenantId = me.tenant.id;
  const storeId = me.stores[0].id;

  const products = [];
  for (let p = 0; p < 5; p += 1) {
    products.push(must(await api('/products', { token, method: 'POST', body: {
      name: `Item ${p}`, sku: `L-${p}`, price: `${5 + p * 3}.50`, cost: '2', opening_stock: 1000000 } }), 201, 'product').id);
  }
  // Extra registers go in directly, so the trial plan's register limit does
  // not cap the test.
  const registers = [signup.register_id];
  for (let r = 1; r < opts.registers; r += 1) {
    registers.push((await adminPool.query(
      'INSERT INTO registers (tenant_id, store_id, name) VALUES ($1, $2, $3) RETURNING id',
      [tenantId, storeId, `Till ${r + 1}`])).rows[0].id);
  }
  for (const registerId of registers) {
    must(await api('/shifts/open', { token, method: 'POST', body: { register_id: registerId, opening_float_cents: 0 } }), 201, 'open shift');
  }
  return { slug, tenantId, token, products, registers };
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function checkout(tenant, registerId, n, results, at = 0) {
  const started = performance.now();
  try {
    if (n % opts.catalogEvery === 0) {
      const cat = await api('/products', { token: tenant.token });
      if (cat.status !== 200) throw new Error(`catalogue HTTP ${cat.status}`);
    }
    const lines = Array.from({ length: 1 + (n % 4) }, (_, k) => ({
      product_id: tenant.products[(n + k) % tenant.products.length], qty: 1 + (k % 3) }));
    const r = await api('/sales', { token: tenant.token, method: 'POST', body: {
      idempotency_key: crypto.randomUUID(), register_id: registerId, lines,
      payments: [{ method: 'cash', amount_cents: 1000000 }] } });
    if (r.status !== 201) throw new Error(`sale HTTP ${r.status} ${r.data?.error || ''}`);
    const ms = performance.now() - started;
    results.ok.push(ms);
    results.timed.push({ ms: Math.round(ms), at_s: Number(at.toFixed(1)) });
  } catch (err) {
    results.errors.push(err.message);
    results.failedMs.push(performance.now() - started);
  }
}

async function cleanup() {
  const slugs = (await adminPool.query('SELECT slug FROM tenants WHERE slug LIKE $1', [`${prefix}-%`])).rows.map((r) => r.slug);
  if (!slugs.length) return;
  await adminPool.query('DELETE FROM gateway_charges WHERE tenant_id IN (SELECT id FROM tenants WHERE slug = ANY($1))', [slugs]);
  await adminPool.query('DELETE FROM tenants WHERE slug = ANY($1)', [slugs]);
  await adminPool.query('DELETE FROM users WHERE email LIKE $1', [`owner-${prefix}-%@example.test`]);
}

async function main() {
  const peakPerSec = (opts.tenants * opts.registers * opts.peakPerRegisterPerMin) / 60;
  const ratePerSec = peakPerSec * opts.multiplier;
  console.log(`TE-05 checkout load test against ${opts.base}`);
  console.log(`  expected peak ${peakPerSec.toFixed(2)} sales/s (${opts.tenants} businesses x ${opts.registers} registers x ${opts.peakPerRegisterPerMin}/min)`);
  console.log(`  running ${opts.multiplier}x = ${ratePerSec.toFixed(1)} sales/s for ${opts.seconds}s`);

  const tenants = [];
  for (let i = 0; i < opts.tenants; i += 1) tenants.push(await setupTenant(i));
  const tills = tenants.flatMap((t) => t.registers.map((r) => ({ tenant: t, registerId: r })));
  console.log(`  set up ${tenants.length} businesses, ${tills.length} registers`);

  // Warm-up, not measured: one sale on every till.
  const warmup = { ok: [], timed: [], errors: [], failedMs: [] };
  for (const till of tills) await checkout(till.tenant, till.registerId, 0, warmup);
  if (warmup.errors.length) throw new Error(`warm-up sale failed: ${warmup.errors[0]}`);

  const results = { ok: [], timed: [], errors: [], failedMs: [] };
  const total = Math.round(ratePerSec * opts.seconds);
  const intervalMs = 1000 / ratePerSec;
  const inflight = [];
  const t0 = performance.now();
  for (let n = 0; n < total; n += 1) {
    const due = t0 + n * intervalMs;
    const wait = due - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const till = tills[n % tills.length];
    inflight.push(checkout(till.tenant, till.registerId, Math.floor(n / tills.length), results, (n * intervalMs) / 1000));
  }
  await Promise.all(inflight);
  const elapsed = (performance.now() - t0) / 1000;

  const sorted = [...results.ok].sort((a, b) => a - b);
  const report = {
    sales: total,
    succeeded: results.ok.length,
    failed: results.errors.length,
    error_rate: results.errors.length / total,
    achieved_per_sec: results.ok.length / elapsed,
    target_per_sec: ratePerSec,
    p50_ms: Math.round(percentile(sorted, 50)),
    p95_ms: Math.round(percentile(sorted, 95)),
    p99_ms: Math.round(percentile(sorted, 99)),
    max_ms: Math.round(sorted.at(-1) || 0),
  };
  const failures = [];
  if (report.error_rate > thresholds.errorRate) failures.push(`error rate ${(report.error_rate * 100).toFixed(2)}% > ${thresholds.errorRate * 100}%`);
  if (report.p95_ms > thresholds.p95) failures.push(`p95 ${report.p95_ms}ms > ${thresholds.p95}ms`);
  if (report.p99_ms > thresholds.p99) failures.push(`p99 ${report.p99_ms}ms > ${thresholds.p99}ms`);
  if (report.max_ms > thresholds.max) failures.push(`slowest sale ${report.max_ms}ms > ${thresholds.max}ms`);
  if (report.achieved_per_sec < ratePerSec * thresholds.throughput) failures.push(`throughput ${report.achieved_per_sec.toFixed(1)}/s < ${(ratePerSec * thresholds.throughput).toFixed(1)}/s`);

  console.log(JSON.stringify(report, null, 2));
  console.log(`slowest (ms @ seconds into the run): ${[...results.timed].sort((a, b) => b.ms - a.ms).slice(0, 10).map((s) => `${s.ms}@${s.at_s}`).join(', ')}`);
  if (results.errors.length) {
    const counts = {};
    for (const e of results.errors) counts[e] = (counts[e] || 0) + 1;
    console.log('errors:', counts);
  }
  console.log(failures.length ? `FAIL: ${failures.join('; ')}` : 'PASS: checkout holds at 10x expected peak');
  return failures.length ? 1 : 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error('load test could not run:', err.message);
} finally {
  await cleanup().catch((err) => console.error('cleanup failed:', err.message));
  await closePools();
}
process.exit(code);
