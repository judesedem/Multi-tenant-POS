// Integration tests against a real PostgreSQL (run inside the app container:
// `./build.sh test`). They create two throwaway tenants and remove them after.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/server.js';
import { adminPool, withTenant, appPool, closePools } from '../src/db.js';
import { migrate } from '../src/migrate.js';

const run = crypto.randomBytes(3).toString('hex');
const A = { slug: `test-a-${run}`, email: `owner-a-${run}@example.test` };
const B = { slug: `test-b-${run}`, email: `owner-b-${run}@example.test` };
let server;
let base;

async function call(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data };
}

async function signup(t) {
  const r = await call('/auth/signup', { method: 'POST', body: {
    business_name: `Test ${t.slug}`, slug: t.slug, email: t.email, password: 'password123', owner_name: 'Owner',
    currency: 'USD', timezone: 'UTC', tax_name: 'VAT', tax_rate: 10, owner_pin: '9999',
  } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  t.token = r.data.token;
  t.register = r.data.register_id;
  const me = await call('/auth/me', { token: t.token });
  t.id = me.data.tenant.id;
  const p = await call('/products', { token: t.token, method: 'POST', body: { name: 'Widget', sku: 'W-1', price: '10.00', cost: '4' } });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  t.product = p.data.id;
}

before(async () => {
  await migrate();
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await signup(A);
  await signup(B);
});

after(async () => {
  await adminPool.query('DELETE FROM tenants WHERE slug = ANY($1)', [[A.slug, B.slug]]);
  await adminPool.query("DELETE FROM users WHERE email LIKE $1", [`%-${run}@example.test`]);
  server.close();
  await closePools();
});

// ---------------------------------------------------------------- US-103 tenant isolation

test('RLS: a tenant-bound transaction only sees its own rows', async () => {
  const rows = await withTenant(A.id, async (c) => (await c.query('SELECT tenant_id FROM products')).rows);
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => r.tenant_id === A.id));
});

test('RLS: writing a row for another tenant is rejected', async () => {
  await assert.rejects(
    withTenant(A.id, (c) => c.query(
      "INSERT INTO products (tenant_id, name, sku, price_cents) VALUES ($1, 'Sneaky', 'X-1', 1)", [B.id])),
    /row-level security/);
});

test('RLS: updating another tenant\'s rows silently affects nothing', async () => {
  const n = await withTenant(A.id, async (c) => (await c.query('UPDATE products SET price_cents = 1 WHERE id = $1', [B.product])).rowCount);
  assert.equal(n, 0);
});

test('RLS: with no tenant bound the app role sees nothing', async () => {
  const { rows } = await appPool.query('SELECT count(*)::int AS n FROM products');
  assert.equal(rows[0].n, 0);
  const users = await appPool.query('SELECT count(*)::int AS n FROM users');
  assert.equal(users.rows[0].n, 0);
});

test('API: tenant A cannot read or sell tenant B\'s product', async () => {
  const list = await call('/products', { token: A.token });
  assert.ok(!list.data.some((p) => p.id === B.product));
  const put = await call(`/products/${B.product}`, { token: A.token, method: 'PUT', body: { name: 'x', sku: 'x', price: '1' } });
  assert.equal(put.status, 404);
});

// ---------------------------------------------------------------- checkout

test('selling needs an open shift; sale totals are computed by the server', async () => {
  const sale = { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 3 }], payments: [{ method: 'cash', amount_cents: 5000 }] };
  const noShift = await call('/sales', { token: A.token, method: 'POST', body: sale });
  assert.equal(noShift.status, 409);

  const open = await call('/shifts/open', { token: A.token, method: 'POST', body: { register_id: A.register, opening_float_cents: 10000 } });
  assert.equal(open.status, 201);

  const r = await call('/sales', { token: A.token, method: 'POST', body: sale });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.total_cents, 3300); // 3 x 10.00 + 10% VAT
  assert.equal(r.data.payments[0].change_cents, 1700);
  A.sale = r.data;

  // US-902: replaying the same idempotency key returns the original sale.
  const replay = await call('/sales', { token: A.token, method: 'POST', body: sale });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.id, r.data.id);
  assert.equal(replay.data.replayed, true);

  // Tenant B cannot see tenant A's sale.
  const peek = await call(`/sales/${r.data.id}`, { token: B.token });
  assert.equal(peek.status, 404);
});

test('a payment short of the total is rejected', async () => {
  const r = await call('/sales', { token: A.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: A.register, lines: [{ product_id: A.product, qty: 1 }],
    payments: [{ method: 'card', amount_cents: 500 }] } });
  assert.equal(r.status, 400);
});

test('cashier needs a manager PIN for a big discount and for refunds', async () => {
  const add = await call('/staff', { token: A.token, method: 'POST', body: {
    full_name: 'Casey Cashier', email: `cashier-a-${run}@example.test`, role: 'cashier', pin: '4321' } });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  const pin = await call('/auth/pin', { token: A.token, method: 'POST', body: { pin: '4321' } });
  assert.equal(pin.status, 200);
  const cashier = pin.data.token;

  const body = { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 1, discount_pct: 50 }], payments: [{ method: 'cash', amount_cents: 1000 }] };
  const denied = await call('/sales', { token: cashier, method: 'POST', body });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.approval_required, true);
  const wrong = await call('/sales', { token: cashier, method: 'POST', body: { ...body, approval_pin: '0000' } });
  assert.equal(wrong.status, 403);
  const ok = await call('/sales', { token: cashier, method: 'POST', body: { ...body, approval_pin: '9999' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.ok(ok.data.approved_by);

  const line = A.sale.lines[0];
  const refundBody = { register_id: A.register, method: 'cash', reason: 'Damaged item', lines: [{ line_id: line.id, qty: 1 }] };
  const needs = await call(`/sales/${A.sale.id}/refund`, { token: cashier, method: 'POST', body: refundBody });
  assert.equal(needs.status, 403);
  const refund = await call(`/sales/${A.sale.id}/refund`, { token: cashier, method: 'POST', body: { ...refundBody, approval_pin: '9999' } });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal(refund.data.total_cents, -1100);

  // Cannot refund more than was sold.
  const tooMany = await call(`/sales/${A.sale.id}/refund`, { token: A.token, method: 'POST', body: { ...refundBody, lines: [{ line_id: line.id, qty: 3 }] } });
  assert.equal(tooMany.status, 400);

  // Cashiers cannot see staff management.
  const staff = await call('/staff', { token: cashier });
  assert.equal(staff.status, 403);
});

test('shift close computes expected cash and variance', async () => {
  const cur = await call(`/shifts/current?register_id=${A.register}`, { token: A.token });
  // float 100.00 + 33.00 + 10.00 (two cash sales, net of change) - 11.00 refund
  assert.equal(cur.data.expected_cash_cents, 10000 + 3300 + 550 - 1100);
  const closed = await call(`/shifts/${cur.data.id}/close`, { token: A.token, method: 'POST', body: { counted_cash_cents: 12700 } });
  assert.equal(closed.status, 200);
  assert.equal(closed.data.variance_cents, 12700 - (10000 + 3300 + 550 - 1100));
});

test('audit log records the refund and cannot be altered by the app role', async () => {
  const log = await call('/audit', { token: A.token });
  assert.ok(log.data.some((e) => e.action === 'sale.refunded'));
  await assert.rejects(withTenant(A.id, (c) => c.query('DELETE FROM audit_log')), /permission denied|append-only/);
});

test('platform admin can suspend a tenant, which blocks its users', async () => {
  await adminPool.query("UPDATE tenants SET status = 'suspended' WHERE id = $1", [B.id]);
  const r = await call('/products', { token: B.token });
  assert.equal(r.status, 403);
  const login = await call('/auth/login', { method: 'POST', body: { email: B.email, password: 'password123' } });
  assert.equal(login.status, 403);
});
