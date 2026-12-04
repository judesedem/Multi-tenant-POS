// Integration tests against a real PostgreSQL (run inside the app container:
// `./build.sh test`). They create two throwaway tenants and remove them after.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/server.js';
import { adminPool, withTenant, appPool, closePools } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { outbox } from '../src/mailer.js';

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

function emailedToken(to, kind) {
  const mail = outbox.findLast((m) => m.to === to && m.text.includes(`#/${kind}/`));
  assert.ok(mail, `a ${kind} email was sent to ${to}`);
  return mail.text.match(new RegExp(`#/${kind}/([a-f0-9]{64})`))[1];
}

async function signup(t) {
  const r = await call('/auth/signup', { method: 'POST', body: {
    business_name: `Test ${t.slug}`, slug: t.slug, email: t.email, password: 'password123', owner_name: 'Owner',
    currency: 'USD', timezone: 'UTC', tax_name: 'VAT', tax_rate: 10, owner_pin: '9999',
  } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.verify_required, true);
  const v = await call('/auth/verify', { method: 'POST', body: { token: emailedToken(t.email, 'verify') } });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  t.token = v.data.token;
  t.register = r.data.register_id;
  const me = await call('/auth/me', { token: t.token });
  t.id = me.data.tenant.id;
  t.store = me.data.stores[0].id;
  const p = await call('/products', { token: t.token, method: 'POST', body: {
    name: 'Widget', sku: 'W-1', price: '10.00', cost: '4', opening_stock: 100 } });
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
  await adminPool.query('DELETE FROM tenants WHERE slug = ANY($1)', [[A.slug, B.slug, `test-c-${run}`]]);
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

// ---------------------------------------------------------------- EP-06 inventory

test('inventory: sales and refunds move stock, overselling is refused, adjustments are recorded', async () => {
  const stockOf = async (productId) => {
    const r = await call(`/inventory?store_id=${A.store}`, { token: A.token });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.rows.find((x) => x.id === productId)?.qty;
  };
  // Widget: opened with 100, sold 3 and 1, one refunded back to the shelf.
  assert.equal(await stockOf(A.product), 97);

  const g = await call('/products', { token: A.token, method: 'POST', body: {
    name: 'Gadget', sku: 'G-1', price: '2.00', opening_stock: 5, reorder_point: 3, reorder_qty: 12 } });
  assert.equal(g.status, 201, JSON.stringify(g.data));
  const sell = (qty, extra = {}) => call('/sales', { token: A.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: A.register, lines: [{ product_id: g.data.id, qty }],
    payments: [{ method: 'cash', amount_cents: 10000 }], ...extra } });

  const first = await sell(3);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(await stockOf(g.data.id), 2);
  const alert = outbox.findLast((m) => m.to === A.email && m.subject.startsWith('Low stock'));
  assert.ok(alert, 'owner is emailed when an item reaches its reorder point');
  assert.match(alert.text, /Gadget: 2 left \(reorder at 3, usual order 12\)/);

  const oversell = await sell(3);
  assert.equal(oversell.status, 409);
  assert.match(oversell.data.error, /Only 2 of "Gadget" left/);
  assert.equal(await stockOf(g.data.id), 2, 'a refused sale changes nothing');

  // A sale rung up while the till was offline has already happened.
  assert.equal((await sell(3, { offline: true })).status, 201);
  assert.equal(await stockOf(g.data.id), -1);

  const adjust = (body) => call('/inventory/adjustments', { token: A.token, method: 'POST',
    body: { store_id: A.store, product_id: g.data.id, ...body } });
  assert.equal((await adjust({ mode: 'count', qty: 10 })).data.after, 10);
  assert.equal((await adjust({ reason: 'received', qty: 5, note: 'Invoice 42' })).data.after, 15);
  assert.equal((await adjust({ reason: 'damaged', qty: 2 })).data.after, 13, 'damage always removes stock');
  assert.equal((await adjust({ reason: 'other', qty: 1 })).status, 400, 'other needs a note');
  assert.equal((await adjust({ reason: 'made-up', qty: 1 })).status, 400);

  // Refund without restocking (damaged goods) leaves stock alone.
  const line = first.data.lines[0];
  const refund = await call(`/sales/${first.data.id}/refund`, { token: A.token, method: 'POST', body: {
    register_id: A.register, method: 'cash', reason: 'Damaged item', restock: false, lines: [{ line_id: line.id, qty: 1 }] } });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal(await stockOf(g.data.id), 13);

  const moves = await call(`/inventory/movements?product_id=${g.data.id}`, { token: A.token });
  assert.deepEqual(moves.data.map((m) => m.reason), ['damaged', 'received', 'count', 'sale', 'sale', 'opening']);
  assert.deepEqual(moves.data.map((m) => m.qty_after), [13, 15, 10, -1, 2, 5]);

  const dash = await call('/reports/dashboard', { token: A.token });
  assert.equal(dash.data.low_stock_count, 0, 'back above the reorder point');

  // Access: cashiers cannot manage stock, other tenants cannot see it, history cannot be rewritten.
  const cashier = (await call('/auth/pin', { token: A.token, method: 'POST', body: { pin: '4321' } })).data.token;
  assert.equal((await call(`/inventory?store_id=${A.store}`, { token: cashier })).status, 403);
  assert.equal((await call(`/inventory?store_id=${A.store}`, { token: B.token })).status, 404);
  await assert.rejects(withTenant(A.id, (c) => c.query('UPDATE stock_movements SET change = 1')), /permission denied/);
});

// ---------------------------------------------------------------- US-604 purchasing

test('purchase orders: draft, send, partial and full receiving update stock and cost', async () => {
  const api = (path, method = 'GET', body) => call(path, { token: A.token, method, body });
  const sup = await api('/purchasing/suppliers', 'POST', { name: 'Acme Supplies', email: `supplier-${run}@example.test` });
  assert.equal(sup.status, 201, JSON.stringify(sup.data));
  assert.equal((await api('/purchasing/suppliers', 'POST', { name: 'Acme Supplies' })).status, 409);

  const products = (await api(`/products?store_id=${A.store}`)).data;
  const widget = products.find((p) => p.sku === 'W-1');
  const gadget = products.find((p) => p.sku === 'G-1');
  const service = await api('/products', 'POST', { name: 'Gift wrap', sku: 'SVC-1', price: '1', track_stock: false });
  const order = (lines) => ({ supplier_id: sup.data.id, store_id: A.store, expected_on: '2030-01-31', lines });

  assert.equal((await api('/purchasing/orders', 'POST', order([{ product_id: service.data.id, qty: 1, unit_cost: '1' }]))).status, 400,
    'untracked products cannot be ordered');
  const draft = await api('/purchasing/orders', 'POST', order([
    { product_id: widget.id, qty: 10, unit_cost: '6.00' }, { product_id: gadget.id, qty: 5, unit_cost: '2.00' }]));
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(draft.data.status, 'draft');
  assert.equal(draft.data.po_number, 'PO-0001');
  assert.equal(draft.data.total_cents, 7000);
  const id = draft.data.id;

  assert.equal((await api(`/purchasing/orders/${id}/receive`, 'POST', { lines: [{ line_id: draft.data.lines[0].id, qty: 1 }] })).status, 409,
    'a draft cannot be received');
  const edited = await api(`/purchasing/orders/${id}`, 'PUT', order([
    { product_id: widget.id, qty: 20, unit_cost: '6.00' }, { product_id: gadget.id, qty: 5, unit_cost: '2.00' }]));
  assert.equal(edited.data.total_cents, 13000);

  const sent = await api(`/purchasing/orders/${id}/send`, 'POST');
  assert.equal(sent.data.status, 'sent');
  assert.ok(outbox.some((m) => m.to === `supplier-${run}@example.test` && m.subject.includes('PO-0001')), 'supplier is emailed');
  assert.equal((await api(`/purchasing/orders/${id}`, 'PUT', order([{ product_id: widget.id, qty: 1, unit_cost: '1' }]))).status, 409);

  const wLine = sent.data.lines.find((l) => l.product_id === widget.id);
  const gLine = sent.data.lines.find((l) => l.product_id === gadget.id);
  const part = await api(`/purchasing/orders/${id}/receive`, 'POST', { lines: [{ line_id: wLine.id, qty: 10, unit_cost: '7.00' }], note: 'DN-1' });
  assert.equal(part.status, 200, JSON.stringify(part.data));
  assert.equal(part.data.status, 'partially_received');
  const widgetNow = (await api(`/products?store_id=${A.store}`)).data.find((p) => p.sku === 'W-1');
  assert.equal(widgetNow.stock_qty, widget.stock_qty + 10);
  // Weighted average: (on hand x old cost + received x invoice cost) / new on hand.
  assert.equal(widgetNow.cost_cents, Math.round((widget.stock_qty * 400 + 10 * 700) / (widget.stock_qty + 10)));

  assert.equal((await api(`/purchasing/orders/${id}/receive`, 'POST', { lines: [{ line_id: wLine.id, qty: 11 }] })).status, 400,
    'cannot receive more than is due');
  const full = await api(`/purchasing/orders/${id}/receive`, 'POST', { lines: [{ line_id: wLine.id, qty: 10 }, { line_id: gLine.id, qty: 5 }] });
  assert.equal(full.data.status, 'received');
  assert.equal((await api(`/purchasing/orders/${id}/close`, 'POST')).status, 409);

  const moves = (await api(`/inventory/movements?product_id=${gadget.id}`)).data;
  assert.equal(moves[0].reason, 'received');
  assert.equal(moves[0].change, 5);
  assert.match(moves[0].note, /PO-0001/);

  // Another sent order can be closed when the rest will not come.
  const second = await api('/purchasing/orders', 'POST', order([{ product_id: gadget.id, qty: 3, unit_cost: '2' }]));
  assert.equal(second.data.po_number, 'PO-0002');
  await api(`/purchasing/orders/${second.data.id}/send`, 'POST');
  assert.equal((await api(`/purchasing/orders/${second.data.id}/close`, 'POST', { reason: 'Discontinued' })).data.status, 'closed');
  assert.equal((await api('/purchasing/orders?status=open')).data.length, 0);

  // Isolation and access.
  assert.equal((await call(`/purchasing/orders/${id}`, { token: B.token })).status, 404);
  assert.equal((await call('/purchasing/suppliers', { token: B.token })).data.length, 0);
  const cashier = (await call('/auth/pin', { token: A.token, method: 'POST', body: { pin: '4321' } })).data.token;
  assert.equal((await call('/purchasing/orders', { token: cashier })).status, 403);
});

test('shift close computes expected cash and variance', async () => {
  const cur = await call(`/shifts/current?register_id=${A.register}`, { token: A.token });
  // float 100.00 + 33.00 + 5.50 (two widget sales, net of change) - 11.00 refund
  // + 2 x 6.60 (gadget sales in the inventory test; the oversell was refused) - 2.20 gadget refund
  const expected = 10000 + 3300 + 550 - 1100 + 2 * 660 - 220;
  assert.equal(cur.data.expected_cash_cents, expected);
  const closed = await call(`/shifts/${cur.data.id}/close`, { token: A.token, method: 'POST', body: { counted_cash_cents: 13800 } });
  assert.equal(closed.status, 200);
  assert.equal(closed.data.variance_cents, 13800 - expected);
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

// ---------------------------------------------------------------- password reset

test('forgot password: same reply for unknown emails, single-use link, old sessions revoked', async () => {
  const unknown = await call('/auth/forgot', { method: 'POST', body: { email: `nobody-${run}@example.test` } });
  const known = await call('/auth/forgot', { method: 'POST', body: { email: A.email } });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.data, known.data);

  assert.ok(!outbox.some((m) => m.to === `nobody-${run}@example.test`));
  const token = emailedToken(A.email, 'reset');
  const stored = await adminPool.query(
    'SELECT token_hash FROM password_resets r JOIN users u ON u.id = r.user_id WHERE u.email = $1', [A.email]);
  assert.notEqual(stored.rows[0].token_hash, token, 'only a hash of the token is stored');

  assert.equal((await call('/auth/reset', { method: 'POST', body: { token, password: 'short' } })).status, 400);
  assert.equal((await call('/auth/reset', { method: 'POST', body: { token: 'a'.repeat(64), password: 'new-password-1' } })).status, 400);

  // Make sure the old session was issued at least a second before the reset.
  await new Promise((r) => setTimeout(r, 1100));
  const ok = await call('/auth/reset', { method: 'POST', body: { token, password: 'new-password-1' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const reuse = await call('/auth/reset', { method: 'POST', body: { token, password: 'new-password-2' } });
  assert.equal(reuse.status, 400, 'a link works only once');

  assert.equal((await call('/products', { token: A.token })).status, 401, 'old session is signed out');
  assert.equal((await call('/auth/login', { method: 'POST', body: { email: A.email, password: 'password123' } })).status, 401);
  const login = await call('/auth/login', { method: 'POST', body: { email: A.email, password: 'new-password-1' } });
  assert.equal(login.status, 200);
  assert.equal((await call('/products', { token: login.data.token })).status, 200);

  const audit = await withTenant(A.id, async (c) =>
    (await c.query("SELECT 1 FROM audit_log WHERE action = 'auth.password_reset'")).rowCount);
  assert.equal(audit, 1);
});

test('the app role cannot read password reset tokens', async () => {
  await assert.rejects(appPool.query('SELECT * FROM password_resets'), /permission denied/);
});

// ---------------------------------------------------------------- US-101 email verification

test('sign-up: no session until the email is confirmed; the link works once', async () => {
  const email = `owner-c-${run}@example.test`;
  const r = await call('/auth/signup', { method: 'POST', body: {
    business_name: 'Test C', slug: `test-c-${run}`, email, password: 'password123', currency: 'USD', timezone: 'UTC' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.token, undefined, 'no session before confirmation');

  const login = await call('/auth/login', { method: 'POST', body: { email, password: 'password123' } });
  assert.equal(login.status, 403);
  assert.equal(login.data.verify_required, true);
  const wrong = await call('/auth/login', { method: 'POST', body: { email, password: 'wrong-password' } });
  assert.equal(wrong.status, 401, 'a wrong password does not reveal the account is unconfirmed');

  const first = emailedToken(email, 'verify');
  assert.equal((await call('/auth/verify/resend', { method: 'POST', body: { email } })).status, 200);
  const second = emailedToken(email, 'verify');
  assert.notEqual(first, second);
  assert.equal((await call('/auth/verify', { method: 'POST', body: { token: first } })).status, 400, 'resending replaces the old link');

  const v = await call('/auth/verify', { method: 'POST', body: { token: second } });
  assert.equal(v.status, 200);
  assert.equal((await call('/auth/me', { token: v.data.token })).data.tenant.slug, `test-c-${run}`);
  assert.equal((await call('/auth/verify', { method: 'POST', body: { token: second } })).status, 400);
  assert.equal((await call('/auth/login', { method: 'POST', body: { email, password: 'password123' } })).status, 200);
});
