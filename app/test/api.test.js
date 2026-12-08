// Integration tests against a real PostgreSQL (run inside the app container:
// `./build.sh test`). They create two throwaway tenants and remove them after.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/server.js';
import { adminPool, withTenant, appPool, closePools, jobPool, runAsJob, isDatabaseBusy } from '../src/db.js';
import { runJob, every, stopJobs, holder as jobHolder, jobStats } from '../src/jobs.js';
import { migrate } from '../src/migrate.js';
import { outbox, sendMail, setTransport } from '../src/mailer.js';
import { totp, currentStep, fromBase32 } from '../src/mfa.js';
import { acquirer, capturePending, captureKey, CAPTURE_LEASE_SECONDS } from '../src/acquirer.js';
import { provider as momoProvider, reconcilePending } from '../src/momo.js';
import { deliverDue, checkUrl, LEASE_SECONDS } from '../src/webhooks.js';
import { deliverCampaigns } from '../src/campaigns.js';
import { smsOutbox } from '../src/sms.js';
import { forecastDays, backtest, trendFactor, staffingGuide, stockCover } from '../src/forecast.js';
import { ledger, difference, autoPost } from '../src/accounting.js';
import { shop, signWebhook } from '../src/ecommerce.js';
import { resolver, acme, runDomainJobs, clearHostCache } from '../src/domains.js';
import { invalidateFlags } from '../src/flags.js';
import { addMonth, prorate, renewSubscriptions, runDunning, sendTrialReminders, parseSchedule, gateway } from '../src/billing.js';
import bcrypt from 'bcryptjs';
import { computeMetrics, reconciliation } from '../src/metrics.js';
import { dataRequestHousekeeping } from '../src/routes/dataRequests.js';
import { purgeClosedAccounts } from '../src/routes/account.js';
import { periodFor, runScheduledReports } from '../src/scheduledReports.js';
import zlib from 'node:zlib';
import http from 'node:http';
import { resolvePrice } from '../public/shared/calc.js';
import { withinLimit } from '../src/routes/storeCatalog.js';
import jwt from 'jsonwebtoken';
import { roleFor } from '../src/sso.js';
import { backupStore, backupTenant, runBackups, readBackup } from '../src/regions.js';
import { readSecret, weakSecret } from '../src/secrets.js';
import { config, dbSsl } from '../src/config.js';
import { encryptBackup, decryptBackup, masterKey } from '../src/backupCrypto.js';
import pg from 'pg';
import { pruneIdempotencyKeys } from '../src/idempotency.js';
import { setRateLimits, resetTenant, tenantState, invalidateTenant, slotFor, stats as limitStats } from '../src/tenantLimits.js';
import net from 'node:net';
import { SUPPORTED_HARDWARE, matchUsb } from '../public/shared/hardware.js';
import { createHelper, detectDevices, discoverNetwork, encodeReceipt, layout, toAscii, encodeDisplay, CMD } from '../helper/tillcloud-helper.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { luhn, findPans, maskPans } from '../src/pci.js';
import { lifecycle, readiness, drain } from '../src/lifecycle.js';
import { record as recordMetric, flushMetrics, captureError, fingerprint, percentile } from '../src/observability.js';
import { backoffMs, classify as classifySync, newEntry, afterRetry, due as dueEntries, nextDueIn, BACKOFF_MAX_MS, queueAfterOnlineFailure } from '../public/shared/outbox.js';
import { shellManifest } from '../src/offlineShell.js';
import { gateway as cardGateway, signWebhook as signCardWebhook, verifyWebhook as verifyCardWebhook, refundOrphans, refundKey } from '../src/cardGateway.js';

const run = crypto.randomBytes(3).toString('hex');
const A = { slug: `test-a-${run}`, email: `owner-a-${run}@example.test` };
const B = { slug: `test-b-${run}`, email: `owner-b-${run}@example.test` };
const C = {};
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

// A PIN switch ends the session it was made from, so each one starts from a
// fresh owner sign-in and leaves the tenant's main token untouched.
async function pinSwitch(t, pin) {
  const owner = await call('/auth/login', { method: 'POST', body: { email: t.email, password: t.password || 'password123' } });
  assert.equal(owner.status, 200, JSON.stringify(owner.data));
  return call('/auth/pin', { token: owner.data.token, method: 'POST', body: { pin } });
}

function emailedToken(to, kind) {
  const mail = outbox.findLast((m) => m.to === to && m.text.includes(`#/${kind}/`));
  assert.ok(mail, `a ${kind} email was sent to ${to}`);
  return mail.text.match(new RegExp(`#/${kind}/([a-f0-9]{64})`))[1];
}

// US-201: accept the emailed invitation and return the password chosen.
const accepted = new Map();
async function acceptInvite(email, password = 'joined-pass-1') {
  if (!accepted.has(email)) {
    const r = await call('/auth/invite', { method: 'POST', body: { token: emailedToken(email, 'invite'), password } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    accepted.set(email, password);
  }
  return accepted.get(email);
}

async function signup(t) {
  const r = await call('/auth/signup', { method: 'POST', body: {
    business_name: `Test ${t.slug}`, slug: t.slug, email: t.email, password: 'password123', owner_name: 'Owner',
    currency: 'USD', timezone: 'UTC', tax_name: 'VAT', tax_rate: 10, owner_pin: '9999', ...(t.region ? { region: t.region } : {}),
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
  setRateLimits(false); // TE-04 limits are tested on their own
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await signup(A);
  await signup(B);
});

after(async () => {
  await adminPool.query('DELETE FROM gateway_charges WHERE tenant_id IN (SELECT id FROM tenants WHERE slug = ANY($1))', [[A.slug, B.slug, `test-c-${run}`, `test-d-${run}`, `test-e-${run}`, `test-f-${run}`, `test-g-${run}`, `test-h-${run}`, `test-i-${run}`, `test-j-${run}`, `test-k-${run}`, `test-l-${run}`, `test-m-${run}`, `test-n-${run}`, `test-o-${run}`, `test-p-${run}`, `test-q-${run}`, `test-r-${run}`, `test-s-${run}`, `test-t-${run}`, `test-u-${run}`, `test-v-${run}`, `test-w-${run}`, `test-x-${run}`, `test-y-${run}`]]);
  await adminPool.query('DELETE FROM tenants WHERE slug = ANY($1)', [[A.slug, B.slug, `test-c-${run}`, `test-d-${run}`, `test-e-${run}`, `test-f-${run}`, `test-g-${run}`, `test-h-${run}`, `test-i-${run}`, `test-j-${run}`, `test-k-${run}`, `test-l-${run}`, `test-m-${run}`, `test-n-${run}`, `test-o-${run}`, `test-p-${run}`, `test-q-${run}`, `test-r-${run}`, `test-s-${run}`, `test-t-${run}`, `test-u-${run}`, `test-v-${run}`, `test-w-${run}`, `test-x-${run}`, `test-y-${run}`]]);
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

// TE-01 (docs/adr/0001-tenant-isolation.md): no table holding tenant data is
// open to the application role without row-level security.
test('RLS guard: every table with tenant_id is under RLS or closed to the app role', async () => {
  const open = (await adminPool.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      WHERE c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
        AND (has_table_privilege('pos_app', c.oid, 'SELECT') OR has_table_privilege('pos_app', c.oid, 'INSERT')
             OR has_table_privilege('pos_app', c.oid, 'UPDATE') OR has_table_privilege('pos_app', c.oid, 'DELETE'))
        AND (NOT c.relrowsecurity OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))
      ORDER BY 1`)).rows.map((r) => r.relname);
  assert.deepEqual(open, [], `tables with tenant data the app role can use without RLS: ${open.join(', ')}`);
  // Without a tenant bound, the application role sees no tenant rows at all.
  const c = await appPool.connect();
  try {
    assert.equal((await c.query('SELECT count(*)::int AS n FROM sales')).rows[0].n, 0);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM tenants')).rows[0].n, 0);
  } finally { c.release(); }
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
  const pin = await pinSwitch(A, '4321');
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
  const cashier = (await pinSwitch(A, '4321')).data.token;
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
  const cashier = (await pinSwitch(A, '4321')).data.token;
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
  // Later tests carry on as this owner with the new password.
  A.token = login.data.token;
  A.password = 'new-password-1';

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
  C.token = v.data.token;
  C.email = email;
  assert.equal((await call('/auth/me', { token: v.data.token })).data.tenant.slug, `test-c-${run}`);
  assert.equal((await call('/auth/verify', { method: 'POST', body: { token: second } })).status, 400);
  assert.equal((await call('/auth/login', { method: 'POST', body: { email, password: 'password123' } })).status, 200);
});

// ---------------------------------------------------------------- US-203 custom roles

test('custom roles: owner defines them, changes apply at once, no privilege escalation', async () => {
  const owner = (await call('/auth/login', { method: 'POST', body: { email: C.email, password: 'password123' } })).data.token;
  const api = (path, method = 'GET', body, token = owner) => call(path, { token, method, body });

  const builtin = await api('/roles', 'POST', { name: 'Manager', permissions: ['pos.sell'] });
  assert.equal(builtin.status, 400, 'built-in names are reserved');
  assert.equal((await api('/roles', 'POST', { name: 'Odd', permissions: ['launch.rockets'] })).status, 400);
  const role = await api('/roles', 'POST', { name: 'Stock clerk', description: 'Back room',
    permissions: ['inventory.manage', 'products.manage'], discount_limit_pct: 0 });
  assert.equal(role.status, 201, JSON.stringify(role.data));
  assert.equal((await api('/roles', 'POST', { name: 'stock CLERK', permissions: ['pos.sell'] })).status, 409);

  const added = await api('/staff', 'POST', { full_name: 'Kim Clerk', email: `clerk-c-${run}@example.test`, role_id: role.data.id, pin: '1357' });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  const clerk = (await call('/auth/login', { method: 'POST', body: { email: `clerk-c-${run}@example.test`, password: await acceptInvite(added.data.email) } })).data.token;
  const me = await api('/auth/me', 'GET', undefined, clerk);
  assert.equal(me.data.user.role_name, 'Stock clerk');
  assert.deepEqual(me.data.permissions, ['inventory.manage', 'products.manage']);
  assert.equal((await api('/products', 'GET', undefined, clerk)).status, 200);
  assert.equal((await api('/sales', 'GET', undefined, clerk)).status, 403);

  // Editing the role changes what its holders can do on their next request.
  const edited = await api(`/roles/${role.data.id}`, 'PUT', { name: 'Stock clerk', permissions: ['inventory.manage', 'sales.view'] });
  assert.equal(edited.status, 200);
  assert.equal((await api('/sales', 'GET', undefined, clerk)).status, 200);
  assert.equal((await api('/products', 'POST', { name: 'X', sku: 'X-1', price: '1' }, clerk)).status, 403);

  // A custom role that includes "approve" makes its holder a PIN approver.
  const sup = await api('/roles', 'POST', { name: 'Supervisor', permissions: ['approve', 'pos.sell', 'sales.view'], discount_limit_pct: 30 });
  const supStaff = await api('/staff', 'POST', { full_name: 'Sue Supervisor', email: `sup-c-${run}@example.test`, role_id: sup.data.id, pin: '8642' });
  assert.equal(supStaff.status, 201);
  const approvers = await withTenant((await api('/auth/me')).data.tenant.id, async (c) => (await c.query(
    `SELECT m.id FROM memberships m WHERE m.pin_hash IS NOT NULL AND (m.role = ANY($2::text[]) OR EXISTS (
       SELECT 1 FROM roles r WHERE r.id = m.role_id AND $1 = ANY(r.permissions)))`, ['approve', ['owner', 'manager']])).rows);
  assert.ok(approvers.some((a) => a.id === supStaff.data.id));

  // Only owners manage roles; a manager cannot hand out permissions they lack.
  const mgrAdd = await api('/staff', 'POST', { full_name: 'Mo Manager', email: `mgr2-c-${run}@example.test`, role: 'manager' });
  const mgr = (await call('/auth/login', { method: 'POST', body: { email: `mgr2-c-${run}@example.test`, password: await acceptInvite(mgrAdd.data.email) } })).data.token;
  assert.equal((await api('/roles', 'POST', { name: 'Mine', permissions: ['pos.sell'] }, mgr)).status, 403);
  const boss = await api('/roles', 'POST', { name: 'Back office', permissions: ['settings.manage', 'reports.view'] });
  const escalate = await api('/staff', 'POST', { full_name: 'Pat', email: `pat-c-${run}@example.test`, role_id: boss.data.id }, mgr);
  assert.equal(escalate.status, 403);
  assert.match(escalate.data.error, /Change business settings/);
  const clerkRow = (await api('/staff')).data.find((x) => x.email === `clerk-c-${run}@example.test`);
  assert.equal((await api(`/staff/${clerkRow.id}`, 'PUT', { role_id: boss.data.id }, mgr)).status, 403);
  assert.equal((await api(`/staff/${clerkRow.id}`, 'PUT', { role: 'cashier' }, mgr)).status, 200, 'managers can still assign roles within their own permissions');

  // A role in use cannot be deleted.
  assert.equal((await api(`/roles/${sup.data.id}`, 'DELETE')).status, 409);
  assert.equal((await api(`/roles/${role.data.id}`, 'DELETE')).status, 204);

  // Free the plan's user slots for the tests that follow.
  for (const x of (await api('/staff')).data.filter((m) => /^(clerk|sup|mgr2)-c-/.test(m.email))) {
    assert.equal((await api(`/staff/${x.id}`, 'PUT', { active: false })).status, 200);
  }
});

// ---------------------------------------------------------------- US-207 sessions

test('sessions: sign out, owner revokes a staff member, idle lock unlocks only with a PIN', async () => {
  const login = async () => (await call('/auth/login', { method: 'POST', body: { email: C.email, password: 'password123' } })).data.token;
  const t1 = await login();
  const t2 = await login();
  const mine = await call('/auth/sessions', { token: t1 });
  assert.ok(mine.data.filter((x) => !x.current).length >= 2);
  assert.equal((await call('/auth/logout', { token: t2, method: 'POST' })).status, 204);
  const after = await call('/products', { token: t2 });
  assert.equal(after.status, 401);
  assert.equal(after.data.session_ended, true);

  // The owner signs a staff member out of every device.
  await call('/staff', { token: t1, method: 'POST', body: { full_name: 'Sam Cashier', email: `cashier-c-${run}@example.test`, role: 'cashier', pin: '2468' } });
  const cashier = (await call('/auth/pin', { token: await login(), method: 'POST', body: { pin: '2468' } })).data.token;
  assert.equal((await call('/sales', { token: cashier })).status, 200);
  const staff = (await call('/staff', { token: t1 })).data;
  const sam = staff.find((x) => x.email === `cashier-c-${run}@example.test`);
  assert.equal(sam.active_sessions, 1);
  assert.equal((await call(`/staff/${sam.id}/revoke-sessions`, { token: t1, method: 'POST' })).data.revoked, 1);
  assert.equal((await call('/sales', { token: cashier })).status, 401);

  // Idle lock: after the business's idle time the session is locked, not ended.
  const rules = await call('/tenant/security', { token: t1, method: 'PUT', body: { require_mfa: false, idle_lock_minutes: 1 } });
  assert.equal(rules.status, 200, JSON.stringify(rules.data));
  const idle = await login();
  await adminPool.query("UPDATE sessions SET last_seen_at = now() - interval '2 minutes' WHERE user_id = (SELECT id FROM users WHERE email = $1)", [C.email]);
  const locked = await call('/products', { token: idle });
  assert.equal(locked.status, 401);
  assert.equal(locked.data.locked, true);
  assert.equal((await call('/auth/pin', { token: idle, method: 'POST', body: { pin: '0000' } })).status, 401);
  const unlocked = await call('/auth/pin', { token: idle, method: 'POST', body: { pin: '2468' } });
  assert.equal(unlocked.status, 200, JSON.stringify(unlocked.data));
  assert.equal((await call('/sales', { token: unlocked.data.token })).status, 200);
  assert.equal((await call('/products', { token: idle })).data.session_ended, true, 'the locked session is replaced');
  await call('/tenant/security', { token: await login(), method: 'PUT', body: { require_mfa: false, idle_lock_minutes: 15 } });

  // Session and recovery-code tables are out of reach of the RLS app role.
  await assert.rejects(appPool.query('SELECT * FROM sessions'), /permission denied/);
  await assert.rejects(appPool.query('SELECT * FROM mfa_recovery_codes'), /permission denied/);
});

// ---------------------------------------------------------------- US-206 two-factor sign-in

test('two-factor sign-in: set up, codes work once, recovery codes, enforcement for managers', async () => {
  const signIn = () => call('/auth/login', { method: 'POST', body: { email: C.email, password: 'password123' } });
  const token = (await signIn()).data.token;
  const setup = await call('/auth/mfa/setup', { token, method: 'POST' });
  assert.equal(setup.status, 200);
  assert.match(setup.data.uri, /^otpauth:\/\/totp\/TillCloud/);
  assert.match(setup.data.qr_svg, /^<svg/);
  const secret = fromBase32(setup.data.secret);
  const step = currentStep();

  // Owners cannot require two-factor sign-in before using it themselves.
  assert.equal((await call('/tenant/security', { token, method: 'PUT', body: { require_mfa: true, idle_lock_minutes: 15 } })).status, 409);

  assert.equal((await call('/auth/mfa/enable', { token, method: 'POST', body: { code: '000000' } })).status, 400);
  const enabled = await call('/auth/mfa/enable', { token, method: 'POST', body: { code: totp(secret, step) } });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  assert.equal(enabled.data.recovery_codes.length, 10);

  // The password alone is no longer enough.
  const first = await signIn();
  assert.equal(first.data.mfa_required, true);
  assert.equal(first.data.token, undefined);
  const verify = (code) => call('/auth/mfa/verify', { method: 'POST', body: { mfa_token: first.data.mfa_token, code } });
  assert.equal((await verify('123456')).status, 401);
  const next = totp(secret, step + 1);
  const ok = await verify(next);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await call('/auth/me', { token: ok.data.token })).data.user.mfa_enabled, true);
  assert.equal((await verify(next)).status, 401, 'a code works once');
  const recovery = enabled.data.recovery_codes[0];
  assert.equal((await verify(recovery.toLowerCase())).status, 200, 'recovery codes are not case sensitive');
  assert.equal((await verify(recovery)).status, 401, 'a recovery code works once');

  // Enforce it: a manager without two-factor sign-in can only set it up.
  const owner = ok.data.token;
  assert.equal((await call('/tenant/security', { token: owner, method: 'PUT', body: { require_mfa: true, idle_lock_minutes: 15 } })).status, 200);
  const added = await call('/staff', { token: owner, method: 'POST', body: { full_name: 'Max Manager', email: `manager-c-${run}@example.test`, role: 'manager' } });
  const mgr = await call('/auth/login', { method: 'POST', body: { email: `manager-c-${run}@example.test`, password: await acceptInvite(added.data.email) } });
  assert.equal(mgr.status, 200);
  const blocked = await call('/products', { token: mgr.data.token });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.mfa_setup_required, true);
  const me = await call('/auth/me', { token: mgr.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.mfa_setup_required, true);
  assert.equal((await call('/auth/mfa/setup', { token: mgr.data.token, method: 'POST' })).status, 200);

  // The owner cannot turn it off while the business requires it.
  const off = await call('/auth/mfa/disable', { token: owner, method: 'POST', body: { password: 'password123', code: totp(secret, step + 2) } });
  assert.equal(off.status, 409);
});

// ---------------------------------------------------------------- EP-07 customers & loyalty

test('customers: duplicates are flagged, history and points follow sales and refunds, consent is honoured', async () => {
  const owner = A.token;
  const api = (path, method = 'GET', body, token = owner) => call(path, { token, method, body });

  // US-701: phone numbers match however they are typed; the till can still go ahead.
  const pat = await api('/customers', 'POST', { name: 'Pat Doe', phone: '024 412 3456', email: 'Pat@Example.com' });
  assert.equal(pat.status, 201, JSON.stringify(pat.data));
  assert.equal(pat.data.email, 'pat@example.com');
  const dupe = await api('/customers', 'POST', { name: 'Patricia Doe', phone: '+233 24 412 3456' });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.data.duplicates[0].id, pat.data.id);
  assert.equal((await api('/customers', 'POST', { name: 'Patricia Doe', phone: '+233 24 412 3456', force: true })).status, 201);
  assert.equal((await api('/customers', 'POST', { name: 'Nobody' })).status, 400, 'a phone or email is required');
  assert.equal((await api('/customers?q=4123456')).data.length, 2);
  const seen = await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM customers WHERE id = $1', [pat.data.id])).rows[0].n);
  assert.equal(seen, 0, 'other businesses cannot see the customer');

  // US-703: loyalty rules: 1 point per 1.00, 1 point = 0.01, at least 100 points, at most 50% of a sale.
  const rules = await api('/tenant/loyalty', 'PUT', { loyalty_enabled: true, loyalty_points_per_unit: 1,
    loyalty_point_value_cents: 1, loyalty_min_redeem_points: 100, loyalty_max_redeem_pct: 50 });
  assert.equal(rules.status, 200, JSON.stringify(rules.data));
  await api('/shifts/open', 'POST', { register_id: A.register, opening_float_cents: 0 }); // may already be open
  const sell = (qty, extra = {}, token = owner) => api('/sales', 'POST', { idempotency_key: crypto.randomUUID(),
    register_id: A.register, lines: [{ product_id: A.product, qty }], payments: [{ method: 'cash', amount_cents: 20000 }], ...extra }, token);

  const s1 = await sell(10, { customer_id: pat.data.id });
  assert.equal(s1.status, 201, JSON.stringify(s1.data));
  assert.equal(s1.data.total_cents, 11000);
  assert.equal(s1.data.points_earned, 110);
  assert.equal(s1.data.customer_points, 110);
  assert.equal((await sell(1, { redeem_points: 100 })).status, 400, 'points need a customer');

  // A cashier redeems 110 points (11% off a 10.00 item) without approval:
  // points are not a staff discount. 111 is more than the customer has.
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await sell(1, { customer_id: pat.data.id, redeem_points: 111 }, cashier)).status, 400);
  const s2 = await sell(1, { customer_id: pat.data.id, redeem_points: 110 }, cashier);
  assert.equal(s2.status, 201, JSON.stringify(s2.data));
  assert.equal(s2.data.loyalty_discount_cents, 110);
  assert.equal(s2.data.total_cents, 979); // (1000 - 110) + 10% tax
  assert.equal(s2.data.points_earned, 9);
  assert.equal(s2.data.customer_points, 9);
  assert.equal(s2.data.approved_by, null);
  // The cap: 50% of a 10.00 sale is 500 points, even with more in the balance.
  await api(`/customers/${pat.data.id}/points`, 'POST', { change: 1000, note: 'Goodwill' });
  assert.equal((await sell(1, { customer_id: pat.data.id, redeem_points: 501 })).status, 400);

  // Refunding the sale gives back the points used and takes back those earned.
  const refund = await api(`/sales/${s2.data.id}/refund`, 'POST', { register_id: A.register, method: 'cash',
    reason: 'Changed mind', lines: [{ line_id: s2.data.lines[0].id, qty: 1 }] });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal(refund.data.total_cents, -979);

  // US-702: the profile shows visits, spend net of refunds, and the points ledger.
  const profile = (await api(`/customers/${pat.data.id}`)).data;
  assert.equal(profile.points_balance, 9 + 1000 + 110 - 9);
  assert.equal(profile.stats.visits, 2);
  assert.equal(profile.stats.net_spent_cents, 11000);
  assert.equal(profile.sales.length, 3);
  assert.deepEqual(profile.points.map((p) => p.reason), ['refund', 'refund', 'adjust', 'earn', 'redeem', 'earn']);
  assert.equal(profile.points[0].balance_after, profile.points_balance);
  assert.equal(profile.top_products[0].qty, 10);

  // Cashiers find and add customers but cannot open profiles or change points.
  assert.equal((await api('/customers?q=pat', 'GET', undefined, cashier)).status, 200);
  assert.equal((await api(`/customers/${pat.data.id}`, 'GET', undefined, cashier)).status, 403);
  assert.equal((await api(`/customers/${pat.data.id}/points`, 'POST', { change: 50, note: 'x' }, cashier)).status, 403);
  assert.equal((await api(`/customers/${pat.data.id}/points`, 'POST', { change: -5000, note: 'x' })).status, 409);

  // US-704: only customers who currently agree are on the marketing list,
  // and every change is kept.
  const csv = async () => (await fetch(`${base}/api/customers/export/marketing.csv`, { headers: { Authorization: `Bearer ${owner}` } })).text();
  assert.ok(!(await csv()).includes('pat@example.com'));
  assert.equal((await api(`/customers/${pat.data.id}/consent`, 'POST', { consented: true, source: 'till' }, cashier)).data.changed, true);
  assert.ok((await csv()).includes('pat@example.com'));
  await api(`/customers/${pat.data.id}/consent`, 'POST', { consented: false, source: 'customer_request' });
  assert.ok(!(await csv()).includes('pat@example.com'));
  const history = (await api(`/customers/${pat.data.id}`)).data.consent_history;
  assert.deepEqual(history.map((e) => [e.consented, e.source]), [[false, 'customer_request'], [true, 'till']]);

  // The ledger and consent history are append-only for the app role.
  await assert.rejects(withTenant(A.id, (c) => c.query('UPDATE loyalty_ledger SET change = 1')), /permission denied/);
  await assert.rejects(withTenant(A.id, (c) => c.query('DELETE FROM customer_consent_events')), /permission denied/);
});

// ---------------------------------------------------------------- US-306 price lists

test('price lists: customer list beats store list beats normal price; missing items fall back', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const trade = await api('/price-lists', 'POST', { name: 'Wholesale', description: 'Trade buyers' });
  assert.equal(trade.status, 201, JSON.stringify(trade.data));
  assert.equal((await api('/price-lists', 'POST', { name: 'wholesale' })).status, 409);
  const storeList = (await api('/price-lists', 'POST', { name: 'High street' })).data;
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await api('/price-lists', 'POST', { name: 'Mine' }, cashier)).status, 403);

  assert.deepEqual((await api(`/price-lists/${trade.data.id}/items`, 'PUT', { items: [{ product_id: A.product, price: '8.00' }] })).data, { set: 1, removed: 0 });
  await api(`/price-lists/${storeList.id}/items`, 'PUT', { items: [{ product_id: A.product, price: '9.50' }] });
  const widget = (await api('/products')).data.find((p) => p.id === A.product);
  assert.equal(widget.list_prices[trade.data.id], 800);
  assert.equal(widget.price_cents, 1000);
  const items = (await api(`/price-lists/${trade.data.id}/items`)).data.items;
  assert.equal(items.find((i) => i.product_id === A.product).list_price_cents, 800);

  const buyer = (await api('/customers', 'POST', { name: 'Trade Co', phone: '0555 000 111' })).data;
  assert.equal((await api(`/customers/${buyer.id}`, 'PUT', { name: 'Trade Co', phone: '0555 000 111', price_list_id: trade.data.id })).status, 200);
  const sell = (extra = {}) => api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'cash', amount_cents: 2000 }], ...extra }, cashier);
  const price = (r) => { assert.equal(r.status, 201, JSON.stringify(r.data)); return [r.data.lines[0].unit_price_cents, r.data.lines[0].price_list_name]; };

  assert.deepEqual(price(await sell()), [1000, '']);
  assert.deepEqual(price(await sell({ customer_id: buyer.id })), [800, 'Wholesale']);
  assert.equal((await api(`/stores/${A.store}/price-list`, 'PUT', { price_list_id: storeList.id }, cashier)).status, 403);
  assert.equal((await api(`/stores/${A.store}/price-list`, 'PUT', { price_list_id: storeList.id })).status, 200);
  assert.deepEqual(price(await sell()), [950, 'High street']);
  assert.deepEqual(price(await sell({ customer_id: buyer.id })), [800, 'Wholesale'], "the customer's list wins");
  // Off the customer's list: the store's price applies.
  assert.deepEqual((await api(`/price-lists/${trade.data.id}/items`, 'PUT', { items: [{ product_id: A.product, price: '' }] })).data, { set: 0, removed: 1 });
  assert.deepEqual(price(await sell({ customer_id: buyer.id })), [950, 'High street']);

  // Other businesses cannot see the lists; deleting one puts its users back on normal prices.
  assert.equal(await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM price_lists')).rows[0].n), 0);
  assert.equal((await api(`/price-lists/${storeList.id}`, 'DELETE')).status, 204);
  assert.deepEqual(price(await sell()), [1000, '']);
  assert.equal((await api(`/price-lists/${trade.data.id}`, 'DELETE')).status, 204);
  assert.equal((await api(`/customers/${buyer.id}`)).data.price_list_id, null);
});

// ---------------------------------------------------------------- US-305 modifiers

test('modifiers: required and single-choice rules are enforced by the server, prices add up', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const size = await api('/modifiers', 'POST', { name: 'Size', required: true, multiple: false,
    options: [{ name: 'Regular', price: '' }, { name: 'Large', price: '2.50' }], product_ids: [A.product] });
  assert.equal(size.status, 201, JSON.stringify(size.data));
  const extras = (await api('/modifiers', 'POST', { name: 'Extras', multiple: true,
    options: [{ name: 'Gift wrap', price: '1.00' }, { name: 'Card', price: '0.50' }], product_ids: [A.product] })).data;
  assert.equal((await api('/modifiers', 'POST', { name: 'size', options: [{ name: 'x' }] })).status, 409);
  assert.equal((await api('/modifiers', 'POST', { name: 'Empty', options: [] })).status, 400);
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await api('/modifiers', 'POST', { name: 'Mine', options: [{ name: 'x' }] }, cashier)).status, 403);

  const widget = (await api('/products')).data.find((p) => p.id === A.product);
  assert.deepEqual(widget.modifier_groups.map((g) => g.name), ['Size', 'Extras']);
  const [regular, large] = size.data.options.map((o) => o.id);
  const [wrap, card] = extras.options.map((o) => o.id);

  const sell = (modifier_ids) => api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 2, modifier_ids }], payments: [{ method: 'cash', amount_cents: 5000 }] }, cashier);
  const missing = await sell([]);
  assert.equal(missing.status, 400);
  assert.match(missing.data.error, /Choose size/);
  assert.equal((await sell([regular, large])).status, 400, 'only one size');
  assert.equal((await sell([regular, crypto.randomUUID()])).status, 400, 'unknown options are refused');

  const ok = await sell([large, wrap, card]);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.lines[0].unit_price_cents, 1400);
  assert.equal(ok.data.total_cents, 3080); // 2 x 14.00 + 10%
  assert.deepEqual(ok.data.lines[0].modifiers.map((m) => m.name), ['Large', 'Gift wrap', 'Card']);

  // Editing a group keeps option ids, so held baskets still work; refunds keep the options.
  const edited = await api(`/modifiers/${size.data.id}`, 'PUT', { name: 'Size', required: true,
    options: [{ id: regular, name: 'Regular' }, { id: large, name: 'Big', price: '3.00' }], product_ids: [A.product] });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal((await sell([large])).data.lines[0].unit_price_cents, 1300);
  const refund = await api(`/sales/${ok.data.id}/refund`, 'POST', { register_id: A.register, method: 'cash', reason: 'Wrong size',
    lines: [{ line_id: ok.data.lines[0].id, qty: 1 }] });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal(refund.data.lines[0].modifiers.length, 3);

  for (const g of [size.data, extras]) assert.equal((await api(`/modifiers/${g.id}`, 'DELETE')).status, 204);
  assert.equal((await api('/products')).data.find((p) => p.id === A.product).modifier_groups.length, 0);
});

// ---------------------------------------------------------------- US-408 split bills

test('split bills: tenders must add up exactly, each split-by-item sale stands on its own', async () => {
  const sell = (lines, payments) => call('/sales', { token: A.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: A.register, lines, payments } });
  // 3 widgets = 33.00, paid by three people three ways.
  const three = await sell([{ product_id: A.product, qty: 3 }],
    [{ method: 'cash', amount_cents: 1100 }, { method: 'card', amount_cents: 1100 }, { method: 'mobile_money', amount_cents: 1100 }]);
  assert.equal(three.status, 201, JSON.stringify(three.data));
  assert.equal(three.data.payments.length, 3);
  assert.equal((await sell([{ product_id: A.product, qty: 3 }],
    [{ method: 'cash', amount_cents: 1100 }, { method: 'card', amount_cents: 1100 }])).status, 400, 'short by one share');
  assert.equal((await sell([{ product_id: A.product, qty: 3 }],
    [{ method: 'card', amount_cents: 1100 }, { method: 'card', amount_cents: 2300 }])).status, 400, 'cards cannot overpay');
  // Cash on top of a card gives change from the cash.
  const mixed = await sell([{ product_id: A.product, qty: 3 }], [{ method: 'cash', amount_cents: 1100 }, { method: 'card', amount_cents: 2300 }]);
  assert.equal(mixed.status, 201);
  assert.equal(mixed.data.payments.find((x) => x.method === 'cash').change_cents, 100);
  // By item: two receipts whose totals add up to the whole bill.
  const a = await sell([{ product_id: A.product, qty: 1 }], [{ method: 'card', amount_cents: 1100 }]);
  const b = await sell([{ product_id: A.product, qty: 2 }], [{ method: 'cash', amount_cents: 2500 }]);
  assert.equal(a.data.total_cents + b.data.total_cents, three.data.total_cents);
  assert.notEqual(a.data.receipt_no, b.data.receipt_no);
  assert.equal(b.data.payments[0].change_cents, 300);
});

// ---------------------------------------------------------------- US-409 table service

test('tables: open orders, courses fired as kitchen tickets, voids, moving, paying closes the table', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const cashier = (await pinSwitch(A, '4321')).data.token;
  const as = (token) => (path, method = 'GET', body) => api(path, method, body, token);
  const waiter = as(cashier);

  assert.equal((await waiter('/tables', 'POST', { store_id: A.store, name: 'T1' })).status, 403, 'only managers set up tables');
  const t1 = (await api('/tables', 'POST', { store_id: A.store, name: 'T1', area: 'Inside', seats: 2 })).data;
  const t2 = (await api('/tables', 'POST', { store_id: A.store, name: 'T2', area: 'Patio' })).data;
  assert.equal((await api('/tables', 'POST', { store_id: A.store, name: 't1' })).status, 409);
  assert.equal((await api('/auth/me')).data.stores.find((s) => s.id === A.store).has_tables, true);

  const order = await waiter(`/tables/${t1.id}/open`, 'POST', { guests: 3 });
  assert.equal(order.status, 201, JSON.stringify(order.data));
  assert.equal((await waiter(`/tables/${t1.id}/open`, 'POST', {})).status, 409, 'one open order per table');
  const o = order.data.id;
  let r = await waiter(`/tables/orders/${o}/items`, 'POST', { items: [
    { product_id: A.product, qty: 2, course: 1 }, { product_id: A.product, qty: 1, course: 2, note: 'well done' }] });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual(r.data.items.map((i) => [i.course, i.status]), [[1, 'held'], [2, 'held']]);
  assert.equal(r.data.estimate_cents, 3000);

  // Course firing: mains (course 2) can be sent on their own, then the rest.
  r = await waiter(`/tables/orders/${o}/fire`, 'POST', { course: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.tickets.map((t) => t.course), [2]);
  assert.equal((await waiter(`/tables/orders/${o}/fire`, 'POST', { course: 2 })).status, 409);
  r = await waiter(`/tables/orders/${o}/fire`, 'POST', {});
  assert.deepEqual(r.data.tickets.map((t) => t.course), [1]);
  let kitchen = (await waiter(`/tables/kitchen?store_id=${A.store}`)).data.filter((t) => t.order_id === o);
  assert.equal(kitchen.filter((t) => t.status === 'new').length, 2);
  assert.equal(kitchen.find((t) => t.course === 2).items[0].note, 'well done');

  // Sent items cannot be edited, only voided with a reason.
  const main = r.data.items.find((i) => i.course === 2);
  assert.equal((await waiter(`/tables/orders/${o}/items/${main.id}`, 'PUT', { qty: 5 })).status, 409);
  assert.equal((await waiter(`/tables/orders/${o}/items/${main.id}`, 'PUT', { remove: true })).status, 400);
  r = await waiter(`/tables/orders/${o}/items/${main.id}`, 'PUT', { remove: true, reason: 'Sent back' });
  assert.equal(r.data.items.find((i) => i.id === main.id).status, 'void');
  assert.equal(r.data.estimate_cents, 2000);

  // The kitchen bumps a ticket; its items are ready. Recall undoes it.
  const starter = kitchen.find((t) => t.course === 1);
  assert.equal((await waiter(`/tables/kitchen/${starter.id}/done`, 'POST')).status, 204);
  assert.equal((await waiter(`/tables/orders/${o}`)).data.items.find((i) => i.course === 1).status, 'ready');
  assert.equal((await waiter(`/tables/kitchen/${starter.id}/recall`, 'POST')).status, 204);
  assert.equal((await waiter(`/tables/kitchen/${starter.id}/done`, 'POST')).status, 204);
  assert.equal((await waiter(`/tables/kitchen/${starter.id}/done`, 'POST')).status, 409);

  // Move the party, then pay in two parts; the last part frees the table.
  assert.equal((await waiter(`/tables/orders/${o}/move`, 'POST', { table_id: t2.id })).data.table_name, 'T2');
  assert.equal((await api('/tables', 'DELETE', undefined)).status, 404);
  assert.equal((await api(`/tables/${t2.id}`, 'DELETE')).status, 409, 'cannot remove a table with an open order');
  const pay = (qty, close) => waiter('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty }], payments: [{ method: 'cash', amount_cents: 5000 }], table_order_id: o, close_table_order: close });
  const first = await pay(1, false);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.table_order_id, o);
  assert.equal((await waiter(`/tables/orders/${o}`)).data.status, 'open');
  assert.equal((await pay(1, true)).status, 201);
  assert.equal((await waiter(`/tables/orders/${o}`)).data.status, 'paid');
  assert.equal((await pay(1, true)).status, 409, 'a paid table cannot be billed again');
  const floor = (await waiter(`/tables?store_id=${A.store}`)).data;
  assert.ok(floor.every((t) => !t.order_id), 'both tables are free');
  kitchen = (await waiter(`/tables/kitchen?store_id=${A.store}`)).data;
  assert.ok(!kitchen.some((t) => t.order_id === o && t.status === 'new'));

  // Cancelling after food went out needs a reason.
  const o2 = (await waiter(`/tables/${t1.id}/open`, 'POST', {})).data.id;
  await waiter(`/tables/orders/${o2}/items`, 'POST', { items: [{ product_id: A.product }] });
  await waiter(`/tables/orders/${o2}/fire`, 'POST', {});
  assert.equal((await waiter(`/tables/orders/${o2}/cancel`, 'POST', {})).status, 400);
  assert.equal((await waiter(`/tables/orders/${o2}/cancel`, 'POST', { reason: 'Walked out' })).status, 204);

  assert.equal(await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM table_orders')).rows[0].n), 0);
  for (const t of [t1, t2]) assert.equal((await api(`/tables/${t.id}`, 'DELETE')).status, 204);
});

// ---------------------------------------------------------------- US-503 mobile money

test('mobile money: request, signed webhook confirms, one sale per payment, reconciliation', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const cashier = (await pinSwitch(A, '4321')).data.token;
  const ask = (phone, amount_cents = 1100) => api('/momo/requests', 'POST', { register_id: A.register, amount_cents, phone, network: 'MTN' }, cashier);
  const waitFor = async (id) => {
    for (let i = 0; i < 40; i++) {
      const r = (await api(`/momo/requests/${id}`, 'GET', undefined, cashier)).data;
      if (r.status !== 'pending') return r;
      await new Promise((ok) => setTimeout(ok, 250));
    }
    return null;
  };
  const sell = (payment) => api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 1 }], payments: [payment] }, cashier);

  assert.equal((await ask('024')).status, 400);
  const req1 = await ask('024 412 3456');
  assert.equal(req1.status, 201, JSON.stringify(req1.data));
  assert.equal(req1.data.status, 'pending');
  const pay = { method: 'mobile_money', amount_cents: 1100, momo_request_id: req1.data.id };
  assert.equal((await sell(pay)).status, 402, 'not confirmed yet');

  const done = await waitFor(req1.data.id);
  assert.equal(done?.status, 'successful', 'the provider confirmed by webhook');
  assert.equal((await sell({ ...pay, amount_cents: 1000 })).status, 400, 'amount must match');
  const sale = await sell(pay);
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.equal(sale.data.payments[0].reference, req1.data.provider_ref);
  assert.equal((await sell(pay)).status, 409, 'a payment pays for one sale only');

  const declined = await waitFor((await ask('024 412 0000')).data.id);
  assert.equal(declined.status, 'failed');
  assert.match(declined.failure_reason, /declined/);

  // A forged webhook is refused and changes nothing; it is still logged.
  const silent = (await ask('024 412 9999')).data;
  const forged = await fetch(`${base}/api/webhooks/momo`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Momo-Signature': 'f'.repeat(64) },
    body: JSON.stringify({ provider_ref: silent.provider_ref, status: 'successful' }) });
  assert.equal(forged.status, 401);
  assert.equal((await api(`/momo/requests/${silent.id}`)).data.status, 'pending');
  const logged = await withTenant(A.id, async (c) => (await c.query(
    'SELECT signature_ok FROM momo_webhook_events WHERE provider_ref = $1', [silent.provider_ref])).rows);
  assert.deepEqual(logged.map((e) => e.signature_ok), [false]);
  await assert.rejects(withTenant(A.id, (c) => c.query('DELETE FROM momo_webhook_events')), /permission denied/);

  // Nobody answers: reconciliation expires it.
  await adminPool.query("UPDATE momo_requests SET created_at = now() - interval '10 minutes' WHERE id = $1", [silent.id]);
  assert.equal((await api('/momo/reconcile', 'POST', undefined, cashier)).status, 403);
  assert.ok((await api('/momo/reconcile', 'POST')).data.changed >= 1);
  assert.equal((await api(`/momo/requests/${silent.id}`)).data.status, 'expired');

  const rec = (await api('/momo/reconciliation')).data;
  assert.equal(rec.totals.matched, 1);
  assert.equal(rec.totals.matched_cents, 1100);
  assert.equal(rec.totals.failed, 1);
  assert.equal(rec.totals.expired, 1);
  assert.equal(rec.requests.find((r) => r.id === req1.data.id).receipt_no, sale.data.receipt_no);
  assert.equal(await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM momo_requests')).rows[0].n), 0);
});

// ---------------------------------------------------------------- US-507 daily settlements

test('settlements: one statement per gateway per closed day, compared with the tills', async () => {
  const api = (path, method = 'GET', body) => call(path, { token: A.token, method, body });
  const sell = async (payment) => {
    const r = await api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
      lines: [{ product_id: A.product, qty: 1 }], payments: [payment] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  // Two days ago: a card sale, a typed-in mobile money sale, and a customer
  // charged by mobile money whose sale was never finished.
  await adminPool.query("UPDATE tenants SET created_at = now() - interval '5 days' WHERE id = $1", [A.id]);
  const ids = [await sell({ method: 'card', amount_cents: 1100 }), await sell({ method: 'mobile_money', amount_cents: 1100, reference: 'TYPED-1' })];
  await adminPool.query("UPDATE sales SET sold_at = sold_at - interval '2 days' WHERE id = ANY($1::uuid[])", [ids]);
  await adminPool.query(
    `INSERT INTO momo_requests (tenant_id, store_id, register_id, provider, provider_ref, phone, amount_cents, currency, status, created_at, confirmed_at)
     VALUES ($1, $2, $3, 'mock_momo', $4, '0244000111', 2000, 'USD', 'successful', now() - interval '2 days', now() - interval '2 days')`,
    [A.id, A.store, A.register, `MOMO-TEST-${run}`]);

  const report = async () => (await api(`/reports/settlements?from=${day(4)}&to=${day(0)}`)).data;
  let rows = await report();
  assert.equal(rows.length, 8, 'card and mobile money for each of the four closed days');
  const card = rows.find((r) => r.business_date === day(2) && r.gateway === 'card');
  assert.deepEqual([card.statement_cents, card.recorded_cents, card.status], [1100, 1100, 'matched']);
  assert.equal(card.fees_cents, 28); // 2.5% of 11.00
  assert.equal(card.net_payout_cents, 1072);
  const momo = rows.find((r) => r.business_date === day(2) && r.gateway === 'mobile_money');
  assert.deepEqual([momo.statement_cents, momo.recorded_cents, momo.difference_cents], [2000, 1100, 900]);
  assert.match(momo.reasons, /1 typed-in reference/);
  assert.match(momo.reasons, /1 customer charged with no sale/);
  assert.ok(rows.filter((r) => r.business_date !== day(2)).every((r) => r.status === 'matched'));

  // A statement is final: a sale synced late for that day shows as a difference.
  const late = await sell({ method: 'card', amount_cents: 1100 });
  await adminPool.query("UPDATE sales SET sold_at = sold_at - interval '2 days' WHERE id = $1", [late]);
  rows = await report();
  assert.equal(rows.length, 8);
  const again = rows.find((r) => r.business_date === day(2) && r.gateway === 'card');
  assert.deepEqual([again.statement_cents, again.recorded_cents, again.difference_cents], [1100, 2200, -1100]);
  const csv = await fetch(`${base}/api/reports/settlements?from=${day(4)}&to=${day(0)}&format=csv`, { headers: { Authorization: `Bearer ${A.token}` } });
  assert.match(await csv.text(), /^business_date,gateway,/);
  await assert.rejects(withTenant(A.id, (c) => c.query('UPDATE settlement_batches SET net_cents = 0')), /permission denied/);
});

// ---------------------------------------------------------------- US-804 gross profit

test('gross profit: margin per product uses the cost at the time of sale', async () => {
  const api = (path, method = 'GET', body) => call(path, { token: A.token, method, body });
  const p = (await api('/products', 'POST', { name: 'Margin test', sku: `MT-${run}`, price: '10.00', cost: '6.00', opening_stock: 10 })).data;
  const sell = () => api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: p.id, qty: 1 }], payments: [{ method: 'card', amount_cents: 1100 }] });
  assert.equal((await sell()).status, 201);
  const row = async () => (await api('/reports/sales?group=product')).data.find((r) => r.label.startsWith('Margin test'));
  let r = await row();
  assert.deepEqual([r.cost_cents, r.profit_cents, r.margin_pct], [600, 400, 40]);
  // The cost goes up; the sale already made keeps its 40% margin.
  assert.equal((await api(`/products/${p.id}`, 'PUT', { name: 'Margin test', sku: `MT-${run}`, price: '10.00', cost: '8.00' })).status, 200);
  r = await row();
  assert.deepEqual([r.cost_cents, r.margin_pct], [600, 40]);
  assert.equal((await sell()).status, 201);
  r = await row();
  assert.deepEqual([r.cost_cents, r.profit_cents, r.margin_pct], [1400, 600, 30]);
  const cat = (await api('/reports/sales?group=category')).data;
  assert.ok(cat.every((c) => 'margin_pct' in c));
});

// ---------------------------------------------------------------- US-903 offline cards

test('offline cards: kept as pending, captured when the gateway answers, limited by policy', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const t = (await api('/auth/me')).data.tenant;
  const policy = (limit) => api('/tenant', 'PUT', { name: t.name, timezone: t.timezone, currency: t.currency, offline_card_limit: limit });
  const offline = async (reference = '') => {
    const r = await api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register, offline: true,
      sold_at: new Date().toISOString(), lines: [{ product_id: A.product, qty: 1 }],
      payments: [{ method: 'card', amount_cents: 1100, reference, offline_card: true }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };
  const issues = async () => (await api('/sales/payment-issues')).data;

  // Policy 0 (the default): an offline card sale still syncs, but is flagged as not charged.
  assert.equal((await api('/auth/me')).data.tenant.offline_card_limit_cents, 0);
  const over = await offline();
  assert.equal(over.payments[0].capture_status, 'failed');
  assert.match(over.payments[0].capture_error, /offline card limit/);

  assert.equal((await policy('50.00')).status, 200);
  assert.equal((await api('/auth/me')).data.tenant.offline_card_limit_cents, 5000);
  const ok = await offline();
  assert.equal(ok.payments[0].capture_status, 'captured', 'captured as soon as it synced');
  assert.match(ok.payments[0].reference, /^MOCK-CARD-/);

  // The gateway is down: the payment waits, then the retry job captures it.
  acquirer.down = true;
  const waiting = await offline();
  acquirer.down = false;
  assert.equal(waiting.payments[0].capture_status, 'pending');
  assert.ok((await issues()).some((p) => p.sale_id === waiting.id && p.capture_status === 'pending'));
  assert.ok((await capturePending()).captured >= 1);
  assert.ok(!(await issues()).some((p) => p.sale_id === waiting.id));

  // Declined on capture: a manager follows it up.
  const declined = await offline('DECLINE');
  assert.equal(declined.payments[0].capture_status, 'failed');
  const issue = (await issues()).find((p) => p.sale_id === declined.id);
  assert.match(issue.capture_error, /declined/);
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await api(`/sales/payments/${issue.id}/resolve`, 'POST', { note: 'x' }, cashier)).status, 403);
  assert.equal((await api(`/sales/payments/${issue.id}/resolve`, 'POST', { note: 'Customer came back and paid cash' })).status, 204);
  assert.equal((await api(`/sales/payments/${issue.id}/resolve`, 'POST', { note: 'again' })).status, 409);
  assert.ok(!(await issues()).some((p) => p.id === issue.id));
  const overIssue = (await issues()).find((p) => p.sale_id === over.id);
  await api(`/sales/payments/${overIssue.id}/resolve`, 'POST', { note: 'Test tidy-up' });
  await policy('0');
});

// ---------------------------------------------------------------- US-904 register heartbeat

test('registers: heartbeat does not keep a session awake; silent registers with a shift alert once', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const beat = (token, queued = 0) => api(`/registers/${A.register}/heartbeat`, 'POST', { queued_sales: queued }, token);
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await beat(cashier, 2)).status, 204);
  let reg = (await api('/registers/status')).data.registers.find((r) => r.id === A.register);
  assert.deepEqual([reg.status, reg.queued_sales], ['online', 2]);
  assert.equal((await api('/registers/status', 'GET', undefined, cashier)).status, 403);

  // A heartbeat from a locked screen is accepted and does not unlock or refresh the session.
  await adminPool.query("UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE id = (SELECT id FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1)");
  assert.equal((await beat(cashier)).status, 204);
  assert.equal((await api('/sales', 'GET', undefined, cashier)).data.locked, true, 'still locked');

  // Silent for longer than the business allows, with a shift open: one alert to managers.
  assert.equal((await api('/registers/silence', 'PUT', { minutes: 2 })).status, 400);
  assert.equal((await api('/registers/silence', 'PUT', { minutes: 10 })).status, 200);
  await adminPool.query("UPDATE registers SET last_seen_at = now() - interval '11 minutes' WHERE id = $1", [A.register]);
  const { checkSilentRegisters } = await import('../src/routes/registers.js');
  const before = outbox.length;
  assert.ok((await checkSilentRegisters()) >= 1);
  const mail = outbox.slice(before).find((m) => m.to === A.email);
  assert.ok(mail, 'the owner was emailed');
  assert.match(mail.subject, /has not been in touch/);
  assert.equal(await checkSilentRegisters(), 0, 'only once per silence');
  reg = (await api('/registers/status')).data.registers.find((r) => r.id === A.register);
  assert.equal(reg.status, 'silent');

  // It comes back: the alert clears and the return is logged.
  assert.equal((await beat(A.token)).status, 204);
  reg = (await api('/registers/status')).data.registers.find((r) => r.id === A.register);
  assert.deepEqual([reg.status, reg.silence_alerted_at], ['online', null]);
  const back = await withTenant(A.id, async (c) => (await c.query("SELECT 1 FROM audit_log WHERE action = 'register.back_online'")).rowCount);
  assert.equal(back, 1);
  await api('/registers/silence', 'PUT', { minutes: 30 });
});

// ---------------------------------------------------------------- US-1001 public API

test('public API: published spec, scoped keys, rate limits, revocation', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const v1 = async (path, key, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}/api/v1${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
  };
  const spec = await (await fetch(`${base}/api/v1/openapi.json`)).json();
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/products'].get && spec.paths['/sales/{id}'].get);

  assert.equal((await api('/api-keys', 'POST', { name: 'Bad', permissions: ['pos.sell'] })).status, 400, 'till work needs a person');
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await api('/api-keys', 'POST', { name: 'Mine', permissions: ['sales.view'] }, cashier)).status, 403);
  const created = await api('/api-keys', 'POST', { name: 'Shop sync', permissions: ['products.manage', 'sales.view'] });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const key = created.data.key;
  assert.match(key, /^tc_live_[0-9a-f]{8}_/);
  assert.ok(!(await api('/api-keys')).data.some((k) => 'key' in k || 'key_hash' in k), 'the key is never shown again');

  const products = await v1('/products', key);
  assert.equal(products.status, 200);
  assert.ok(products.data.some((p) => p.id === A.product));
  assert.ok(!products.data.some((p) => p.id === B.product), 'only its own business');
  assert.equal(products.headers.get('x-ratelimit-limit'), '120');
  assert.equal((await v1('/customers', key)).status, 403, 'not given customers.manage');
  assert.equal((await v1('/sales', key, { method: 'POST', body: {} })).status, 403, 'cannot ring up sales');
  assert.equal((await v1(`/sales/${A.sale.id}`, key)).data.receipt_no, A.sale.receipt_no);
  assert.equal((await v1('/stores', key)).data[0].registers.length >= 1, true);
  const made = await v1('/products', key, { method: 'POST', body: { name: 'From API', sku: `API-${run}`, price: '3.00' } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const who = await withTenant(A.id, async (c) => (await c.query(
    "SELECT actor_name FROM audit_log WHERE entity_id = $1 ORDER BY id DESC LIMIT 1", [made.data.id])).rows[0]);
  assert.equal(who.actor_name, 'API key: Shop sync');
  assert.equal((await v1('/products', A.token)).status, 401, 'a staff session is not an API key');
  assert.equal((await v1('/products', `${key.slice(0, -2)}xx`)).status, 401);

  // Rate limit per key.
  const slow = (await api('/api-keys', 'POST', { name: 'Slow', permissions: ['sales.view'], rate_limit_per_minute: 2 })).data.key;
  assert.equal((await v1('/sales', slow)).status, 200);
  assert.equal((await v1('/sales', slow)).status, 200);
  const limited = await v1('/sales', slow);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await v1('/products', key)).status, 200, 'other keys are unaffected');

  assert.equal((await api(`/api-keys/${created.data.id}/revoke`, 'POST')).status, 204);
  assert.equal((await v1('/products', key)).status, 401);
  assert.equal((await api(`/api-keys/${created.data.id}/revoke`, 'POST')).status, 404);
});

test('webhooks: signed events from the sale transaction, retries with back-off, safe URLs', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  // A receiver standing in for the customer's system.
  const received = [];
  let answer = 200;
  const receiver = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { received.push({ headers: req.headers, raw }); res.writeHead(answer).end('ok'); });
  }).listen(0);
  await new Promise((r) => receiver.once('listening', r));
  const url = `http://127.0.0.1:${receiver.address().port}/hooks`;
  const flush = async () => {
    const ids = (await adminPool.query("SELECT id FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'pending'", [A.id])).rows;
    for (const { id } of ids) await deliverDue({ deliveryId: id });
  };
  try {
    // Customer URLs may not reach the private network or skip TLS.
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
    await assert.rejects(checkUrl('http://example.com/x'), /https/);
    await assert.rejects(checkUrl('https://127.0.0.1/x'), /public address/);
    await assert.rejects(checkUrl('https://localhost/x'), /public address|could not be found/);
    assert.equal((await api('/webhook-endpoints', 'POST', { url: 'https://10.0.0.5/hook', events: ['sale.created'] })).status, 400);
    process.env.WEBHOOK_ALLOW_PRIVATE = '1';

    const cashier = (await pinSwitch(A, '4321')).data.token;
    assert.equal((await api('/webhook-endpoints', 'GET', null, cashier)).status, 403);
    assert.equal((await api('/webhook-endpoints', 'POST', { url, events: ['nope'] })).status, 400);
    const ep = await api('/webhook-endpoints', 'POST', { url, events: ['sale.created', 'stock.changed'], description: 'Test' });
    assert.equal(ep.status, 201, JSON.stringify(ep.data));
    const secret = ep.data.secret;
    assert.match(secret, /^whsec_/);
    assert.ok(!JSON.stringify((await api('/webhook-endpoints')).data).includes(secret), 'the secret is shown once');

    // A sale queues events in its own transaction; the dispatcher sends them signed.
    const sale = await api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
      lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'card', amount_cents: 1100 }] });
    assert.equal(sale.status, 201, JSON.stringify(sale.data));
    await flush();
    const types = received.map((r) => r.headers['x-tillcloud-event']).sort();
    assert.deepEqual(types, ['sale.created', 'stock.changed']);
    const hit = received.find((r) => r.headers['x-tillcloud-event'] === 'sale.created');
    const [, t, v1] = hit.headers['x-tillcloud-signature'].match(/^t=(\d+),v1=([0-9a-f]{64})$/);
    assert.equal(v1, crypto.createHmac('sha256', secret).update(`${t}.${hit.raw}`).digest('hex'), 'signature checks out');
    const event = JSON.parse(hit.raw);
    assert.equal(event.type, 'sale.created');
    assert.equal(event.business_id, A.id);
    assert.equal(event.data.receipt_no, sale.data.receipt_no);
    assert.equal(event.data.lines[0].product_id, A.product);
    const stock = JSON.parse(received.find((r) => r.headers['x-tillcloud-event'] === 'stock.changed').raw);
    assert.equal(stock.data.change, -1);
    assert.equal(stock.data.qty_after, stock.data.qty_before - 1);

    // A failing receiver is retried later, not straight away; then by hand.
    answer = 500;
    const test1 = await api(`/webhook-endpoints/${ep.data.id}/test`, 'POST');
    assert.equal(test1.data.status, 'pending');
    assert.equal(test1.data.attempts, 1);
    assert.equal(test1.data.last_status_code, 500);
    assert.ok(new Date(test1.data.next_attempt_at) - Date.now() > 50_000, 'backs off about a minute');
    answer = 200;
    const retried = await api(`/webhook-endpoints/deliveries/${test1.data.id}/retry`, 'POST');
    assert.equal(retried.data.status, 'succeeded', JSON.stringify(retried.data));
    assert.equal((await api(`/webhook-endpoints/deliveries/${test1.data.id}/retry`, 'POST')).status, 404, 'delivered ones are not resent');

    // After the last attempt, a delivery is marked failed.
    answer = 503;
    const test2 = (await api(`/webhook-endpoints/${ep.data.id}/test`, 'POST')).data;
    await adminPool.query('UPDATE webhook_deliveries SET attempts = 5, next_attempt_at = now() WHERE id = $1', [test2.id]);
    await deliverDue({ deliveryId: test2.id });
    const log = (await api(`/webhook-endpoints/${ep.data.id}/deliveries?status=failed`)).data;
    assert.deepEqual(log.map((d) => d.id), [test2.id]);
    assert.equal(log[0].attempts, 6);

    // Other businesses cannot see the endpoints or deliveries.
    const leak = await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM webhook_deliveries')).rows[0].n);
    assert.equal(leak, 0);

    // A switched-off endpoint gets no new events; deleted ones go with their history.
    answer = 200;
    assert.equal((await api(`/webhook-endpoints/${ep.data.id}`, 'PUT', { url, events: ['sale.created'], active: false })).status, 200);
    const before = received.length;
    await api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register,
      lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'card', amount_cents: 1100 }] });
    await flush();
    assert.equal(received.length, before);
    assert.equal((await api(`/webhook-endpoints/${ep.data.id}`, 'DELETE')).status, 204);
    assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM webhook_deliveries WHERE endpoint_id = $1', [ep.data.id])).rows[0].n, 0);
  } finally {
    receiver.close();
  }
});

test('billing: proration arithmetic', () => {
  const p = prorate({ oldPrice: 2900, newPrice: 7900, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z',
    now: '2026-01-16T00:00:00Z' });
  assert.deepEqual([p.days_left, p.total_days, p.subtotal_cents, p.amount_due_cents, p.credit_added_cents], [15, 30, 2500, 2500, 0]);
  const down = prorate({ oldPrice: 7900, newPrice: 2900, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z',
    now: '2026-01-16T00:00:00Z', credit: 1000 });
  assert.deepEqual([down.amount_due_cents, down.credit_added_cents, down.credit_applied_cents], [0, 2500, 0]);
  const withCredit = prorate({ oldPrice: 2900, newPrice: 7900, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z',
    now: '2026-01-16T00:00:00Z', credit: 1000 });
  assert.deepEqual([withCredit.credit_applied_cents, withCredit.amount_due_cents], [1000, 1500]);
  // A started day counts as used; at the very end nothing is owed either way.
  assert.equal(prorate({ oldPrice: 2900, newPrice: 7900, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z',
    now: '2026-01-30T12:00:00Z' }).amount_due_cents, 0);
  assert.equal(addMonth('2026-01-31T10:00:00Z').toISOString(), '2026-02-28T10:00:00.000Z');
  assert.equal(addMonth('2026-12-15T10:00:00Z').toISOString(), '2027-01-15T10:00:00.000Z');
});

test('billing: upgrade, downgrade with credit, blocked downgrade, cancel at period end', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const cashier = (await pinSwitch(A, '4321')).data.token;
  assert.equal((await api('/billing/preview?plan_code=growth', 'GET', null, cashier)).status, 403);
  try {
    // From the trial: a full month, charged now.
    const pv = (await api('/billing/preview?plan_code=growth')).data;
    assert.equal(pv.kind, 'new');
    assert.equal(pv.amount_due_cents, 7900);
    const sub = await api('/billing/subscribe', 'POST', { plan_code: 'growth' });
    assert.equal(sub.status, 200, JSON.stringify(sub.data));
    assert.equal(sub.data.invoice.amount_cents, 7900);
    assert.equal((await api('/billing/subscribe', 'POST', { plan_code: 'growth' })).status, 400, 'already on it');

    // Half way through a 30-day period.
    await adminPool.query(`UPDATE tenants SET current_period_start = now() - interval '15 days',
                                              current_period_end = now() + interval '15 days 1 hour' WHERE id = $1`, [A.id]);
    gateway.decline = true;
    const declined = await api('/billing/subscribe', 'POST', { plan_code: 'enterprise' });
    assert.equal(declined.status, 402);
    gateway.decline = false;
    assert.equal((await api('/billing')).data.tenant.plan_code, 'growth', 'a declined payment changes nothing');

    const up = (await api('/billing/preview?plan_code=enterprise')).data;
    assert.equal(up.kind, 'upgrade');
    assert.deepEqual(up.lines.map((l) => l.amount_cents), [-3950, 12450]);
    assert.equal(up.amount_due_cents, 8500);
    const upgraded = (await api('/billing/subscribe', 'POST', { plan_code: 'enterprise' })).data;
    assert.equal(upgraded.invoice.kind, 'proration');
    assert.equal(upgraded.invoice.amount_cents, 8500);

    // Downgrade: nothing charged, the unused difference becomes credit.
    const down = (await api('/billing/subscribe', 'POST', { plan_code: 'growth' })).data;
    assert.equal(down.invoice.amount_cents, 0);
    assert.equal(down.credit_added_cents, 8500);
    let b = (await api('/billing')).data;
    assert.equal(b.tenant.account_credit_cents, 8500);
    assert.equal(b.tenant.plan_code, 'growth');

    // Usage over the smaller plan's limits blocks the downgrade, saying what to do.
    while ((await api('/billing')).data.usage.stores < 2) {
      assert.equal((await api('/stores', 'POST', { name: `Extra ${run}` })).status, 201);
    }
    const blocked = await api('/billing/subscribe', 'POST', { plan_code: 'starter' });
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.error, /active stores; Starter allows 1\. Deactivate 1 store first/);
    assert.ok((await api('/billing/preview?plan_code=starter')).data.blocked.length >= 1);

    // Renewal uses credit first.
    await adminPool.query("UPDATE tenants SET current_period_end = now() - interval '1 minute' WHERE id = $1", [A.id]);
    await renewSubscriptions();
    b = (await api('/billing')).data;
    assert.equal(b.invoices[0].kind, 'renewal');
    assert.equal(b.invoices[0].credit_applied_cents, 7900);
    assert.equal(b.invoices[0].amount_cents, 0);
    assert.equal(b.tenant.account_credit_cents, 600);
    assert.ok(new Date(b.tenant.current_period_end) > new Date(Date.now() + 27 * 86_400_000));

    // Cancel keeps access until the period ends; it can be withdrawn.
    assert.equal((await api('/billing/cancel', 'POST')).status, 200);
    assert.equal((await api('/billing/cancel', 'POST')).status, 409);
    assert.equal((await api('/billing/resume', 'POST')).status, 200);
    assert.equal((await api('/billing/cancel', 'POST')).status, 200);
    await renewSubscriptions();
    assert.equal((await api('/billing')).data.tenant.subscription_status, 'active', 'still paid up');
    await adminPool.query("UPDATE tenants SET current_period_end = now() - interval '1 minute' WHERE id = $1", [A.id]);
    const before = (await api('/billing')).data.invoices.length;
    await renewSubscriptions();
    const ended = (await adminPool.query('SELECT subscription_status FROM tenants WHERE id = $1', [A.id])).rows[0];
    assert.equal(ended.subscription_status, 'canceled');
    assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM subscription_invoices WHERE tenant_id = $1', [A.id])).rows[0].n, before, 'not charged again');
    const actions = (await api('/audit?action=billing.')).data.map((r) => r.action);
    for (const a of ['billing.subscribed', 'billing.upgraded', 'billing.downgraded', 'billing.cancel_scheduled', 'billing.cancel_withdrawn']) {
      assert.ok(actions.includes(a), a);
    }
  } finally {
    gateway.decline = false;
    await adminPool.query(`UPDATE tenants SET subscription_status = 'trialing', trial_ends_at = now() + interval '14 days',
                                              cancel_at_period_end = false WHERE id = $1`, [A.id]);
  }
});

test('dunning: failed renewal is retried on schedule, reminded, recovered or ends in suspension', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const DAY = 86_400_000;
  const adminEmail = `padmin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Test Admin', true, now())`, [adminEmail, await bcrypt.hash('admin-pass-1', 4)]);
  const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
  assert.ok(admin, 'platform admin signed in');
  const lapse = () => adminPool.query(`UPDATE tenants SET status = 'active', subscription_status = 'active', cancel_at_period_end = false,
      current_period_start = now() - interval '1 month', current_period_end = now() - interval '1 minute', account_credit_cents = 0 WHERE id = $1`, [A.id]);
  const latest = async () => (await adminPool.query('SELECT * FROM subscription_invoices WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 1', [A.id])).rows[0];
  const mailsTo = () => outbox.filter((m) => m.to === A.email).length;
  const original = await (await call('/platform/dunning', { token: admin })).data.retry_days;
  try {
    // The schedule is the platform team's to set, and checked.
    assert.throws(() => parseSchedule('3, 1'), /go up/);
    assert.throws(() => parseSchedule(''), /between 1 and/);
    assert.deepEqual(parseSchedule('1, 3 7'), [1, 3, 7]);
    assert.equal((await api('/platform/dunning', 'PUT', { retry_days: [1, 3] })).status, 403, 'tenants cannot');
    assert.equal((await call('/platform/dunning', { token: admin, method: 'PUT', body: { retry_days: '1, 3, 7' } })).status, 200);

    await lapse();
    gateway.decline = true;
    const t0 = Date.now();
    const mails = mailsTo();
    await renewSubscriptions();
    let inv = await latest();
    assert.equal(inv.status, 'failed');
    assert.equal(inv.attempts, 1);
    assert.ok(Math.abs(new Date(inv.next_retry_at) - (t0 + DAY)) < 60_000, 'first retry a day later');
    assert.ok(mailsTo() > mails, 'the owner is told');
    assert.match(outbox.findLast((m) => m.to === A.email).subject, /failed/);
    const me = (await api('/auth/me')).data;
    assert.equal(me.tenant.subscription_status, 'past_due');
    assert.equal(me.subscription_ok, true, 'selling continues while retries run');
    assert.ok((await api('/billing/preview?plan_code=enterprise')).data.blocked[0].includes('unpaid invoice'));

    // Retry 1 fails: the next one is 3 days after the first failure.
    await runDunning(new Date(t0 + DAY + 60_000), { invoiceId: inv.id });
    inv = await latest();
    assert.equal(inv.attempts, 2);
    const firstFailure = (await adminPool.query('SELECT past_due_since FROM tenants WHERE id = $1', [A.id])).rows[0].past_due_since;
    assert.equal(new Date(inv.next_retry_at).getTime(), new Date(firstFailure).getTime() + 3 * DAY);
    const listed = (await call('/platform/dunning', { token: admin })).data.invoices.find((i) => i.id === inv.id);
    assert.equal(listed.attempts, 2);

    // The owner pays from Settings: declined, then paid.
    assert.equal((await api(`/billing/invoices/${inv.id}/pay`, 'POST')).status, 402);
    gateway.decline = false;
    const paid = await api(`/billing/invoices/${inv.id}/pay`, 'POST');
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal(paid.data.status, 'paid');
    assert.equal((await api('/auth/me')).data.tenant.subscription_status, 'active');
    assert.match(outbox.findLast((m) => m.to === A.email).subject, /Payment received/);
    assert.equal((await api(`/billing/invoices/${inv.id}/pay`, 'POST')).status, 400, 'cannot pay twice');

    // This time nothing works: after the last retry, the business is suspended.
    await lapse();
    gateway.decline = true;
    await renewSubscriptions();
    inv = await latest();
    for (const d of [1, 3]) {
      await runDunning(new Date(Date.now() + d * DAY + 60_000), { invoiceId: inv.id });
      assert.equal((await latest()).status, 'failed');
    }
    const last = await call(`/platform/invoices/${inv.id}/retry`, { token: admin, method: 'POST' });
    assert.equal(last.data.suspended, 1);
    inv = await latest();
    assert.equal(inv.status, 'uncollectible');
    assert.equal(inv.attempts, 4);
    assert.equal((await adminPool.query('SELECT status FROM tenants WHERE id = $1', [A.id])).rows[0].status, 'suspended');
    assert.equal((await api('/products')).status, 403, 'suspended businesses are locked out');
    assert.match(outbox.findLast((m) => m.to === A.email).subject, /suspended/);
    const audit = (await adminPool.query("SELECT details FROM audit_log WHERE tenant_id = $1 AND action = 'tenant.suspended' ORDER BY id DESC LIMIT 1", [A.id])).rows[0];
    assert.equal(audit.details.reason, 'Subscription unpaid after dunning');
  } finally {
    gateway.decline = false;
    await adminPool.query('UPDATE platform_settings SET dunning_retry_days = $1', [original]);
    await adminPool.query(`UPDATE tenants SET status = 'active', subscription_status = 'trialing', trial_ends_at = now() + interval '14 days',
                                              past_due_since = NULL WHERE id = $1`, [A.id]);
  }
});

test('SaaS metrics: MRR, new, churn and trial conversion from invoices; reconciliation with the provider', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const today = (await adminPool.query('SELECT current_date::text AS d')).rows[0].d;
  const row = async (day) => {
    await computeMetrics(day, day);
    return (await adminPool.query('SELECT * FROM saas_metrics_daily WHERE day = $1', [day])).rows[0];
  };
  await adminPool.query('DELETE FROM subscription_invoices WHERE tenant_id = $1', [A.id]);
  await adminPool.query(`UPDATE tenants SET subscription_status = 'trialing', account_credit_cents = 0,
                                trial_ends_at = date_trunc('day', now()) + interval '23 hours 59 minutes' WHERE id = $1`, [A.id]);
  let periodEnd;
  try {
    assert.equal((await api('/platform/metrics')).status, 403, 'platform only');
    const r0 = await row(today);
    assert.equal((await api('/billing/subscribe', 'POST', { plan_code: 'growth' })).status, 200);
    const r1 = await row(today);
    assert.equal(r1.mrr_cents - r0.mrr_cents, 7900);
    assert.equal(r1.paying_businesses - r0.paying_businesses, 1);
    assert.equal(r1.new_subscriptions - r0.new_subscriptions, 1);
    assert.equal(r1.collected_cents - r0.collected_cents, 7900);
    assert.equal(r1.trials_converted - r0.trials_converted, 1, 'the trial ending today converted');
    assert.equal(r1.trials_ended, r0.trials_ended);

    // Our invoice and the provider's charge agree...
    const inv = (await adminPool.query("SELECT * FROM subscription_invoices WHERE tenant_id = $1 AND kind = 'new'", [A.id])).rows[0];
    let rec = await reconciliation(7);
    assert.ok(!rec.unmatched.some((u) => u.reference === inv.reference));
    // ...until the provider has a charge we never recorded.
    const orphan = `MOCK-SUB-T${run.toUpperCase()}`;
    await adminPool.query('INSERT INTO gateway_charges (reference, tenant_id, amount_cents) VALUES ($1, $2, 2900)', [orphan, A.id]);
    rec = await reconciliation(7);
    assert.equal(rec.reconciled, false);
    assert.equal(rec.unmatched.find((u) => u.reference === orphan)?.kind, 'charge_without_invoice');
    assert.ok(rec.days.find((d) => d.day === today).matches === false);

    // Cancelled: the business churns on the day its paid period ends.
    periodEnd = (await adminPool.query('SELECT period_end::text AS d FROM subscription_invoices WHERE id = $1', [inv.id])).rows[0].d;
    const withA = await row(periodEnd);
    await adminPool.query("UPDATE subscription_invoices SET status = 'uncollectible' WHERE id = $1", [inv.id]);
    const withoutA = await row(periodEnd);
    assert.equal(withA.churned - withoutA.churned, 1);
    assert.equal(withA.churned_mrr_cents - withoutA.churned_mrr_cents, 7900);

    // The dashboard API.
    const adminEmail = `padmin-${run}@example.test`;
    const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
    await computeMetrics(today, today);
    const m = (await call('/platform/metrics?days=30', { token: admin })).data;
    assert.equal(m.summary.as_of, today);
    assert.equal(m.summary.arr_cents, m.summary.mrr_cents * 12);
    assert.ok(m.rows.length >= 1 && m.rows.length <= 30);
    const r = (await call('/platform/reconciliation', { token: admin })).data;
    assert.ok(r.unmatched.some((u) => u.reference === orphan));
  } finally {
    await adminPool.query('DELETE FROM saas_metrics_daily WHERE day > current_date');
    await adminPool.query(`UPDATE tenants SET subscription_status = 'trialing', trial_ends_at = now() + interval '14 days' WHERE id = $1`, [A.id]);
    await adminPool.query('DELETE FROM subscription_invoices WHERE tenant_id = $1', [A.id]);
    await adminPool.query('DELETE FROM gateway_charges WHERE tenant_id = $1', [A.id]);
    await computeMetrics(today, today);
  }
});

test('privacy requests: copy of data, erasure everywhere, deadlines', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  process.env.WEBHOOK_ALLOW_PRIVATE = '1';
  const email = `subject-${run}@example.test`;
  const phone = `+233 20 ${run.slice(0, 3)} 7788`.replace(/[a-f]/g, '5');
  const cust = await api('/customers', 'POST', { name: 'Ama Subject', phone, email, notes: 'Likes green tea', force: true });
  assert.equal(cust.status, 201, JSON.stringify(cust.data));
  const hook = await api('/webhook-endpoints', 'POST', { url: 'http://127.0.0.1:9/hook', events: ['sale.created'] });
  const sale = await api('/sales', 'POST', { idempotency_key: crypto.randomUUID(), register_id: A.register, customer_id: cust.data.id,
    customer_email: email, lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'card', amount_cents: 1100 }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  const cashier = (await pinSwitch(A, '4321')).data.token;
  try {
    assert.equal((await api('/data-requests', 'GET', null, cashier)).status, 403);

    // Access: identity first, then a complete copy.
    const access = await api('/data-requests', 'POST', { kind: 'access', customer_id: cust.data.id, channel: 'email' });
    assert.equal(access.status, 201, JSON.stringify(access.data));
    assert.equal(access.data.subject_name, 'Ama Subject');
    assert.ok(new Date(access.data.due_at) - new Date(access.data.received_at) >= 29.9 * 86_400_000, '30 days to answer');
    assert.equal((await api(`/data-requests/${access.data.id}/complete`, 'POST')).status, 400, 'identity not checked yet');
    await api(`/data-requests/${access.data.id}`, 'PUT', { identity_verified: true });
    const done = await api(`/data-requests/${access.data.id}/complete`, 'POST');
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.equal(done.data.outcome.purchases, 1);
    const res = await fetch(`${base}/api/data-requests/${access.data.id}/export`, { headers: { Authorization: `Bearer ${A.token}` } });
    assert.match(res.headers.get('content-disposition'), /attachment/);
    const copy = await res.json();
    assert.equal(copy.customer.email, email);
    assert.equal(copy.customer.notes, 'Likes green tea');
    assert.equal(copy.purchases[0].receipt_no, sale.data.receipt_no);
    assert.equal(copy.purchases[0].customer_email, email);

    // Deletion: the customer is anonymised everywhere their details were.
    const del = (await api('/data-requests', 'POST', { kind: 'deletion', customer_id: cust.data.id, identity_verified: true })).data;
    const erased = await api(`/data-requests/${del.id}/complete`, 'POST');
    assert.equal(erased.status, 200, JSON.stringify(erased.data));
    const o = erased.data.outcome;
    assert.equal(erased.data.status, 'completed');
    assert.ok(o.customer_anonymised);
    assert.equal(o.receipt_emails_removed, 1);
    assert.ok(o.audit_entries_redacted >= 2, 'customer.created and receipt.emailed');
    assert.ok(o.webhook_payloads_redacted >= 1);
    assert.equal(o.earlier_exports_deleted, 1);
    const c = (await api(`/customers/${cust.data.id}`)).data;
    assert.deepEqual([c.name, c.phone, c.email, c.notes, c.marketing_consent], ['Erased customer', '', '', '', false]);
    assert.ok(c.anonymised_at);
    assert.equal((await api(`/customers?q=${encodeURIComponent('Ama Subject')}`)).data.length, 0);
    assert.equal((await api(`/sales/${sale.data.id}`)).data.customer_email, null);
    assert.equal((await api(`/sales/${sale.data.id}`)).data.total_cents, sale.data.total_cents, 'the sale itself is kept');
    const leftovers = await withTenant(A.id, async (cl) => (await cl.query(
      `SELECT (SELECT count(*) FROM audit_log WHERE details::text LIKE '%' || $1 || '%' OR details::text LIKE '%Ama Subject%')::int AS audit,
              (SELECT count(*) FROM webhook_deliveries WHERE payload::text LIKE '%' || $1 || '%' OR payload::text LIKE '%Ama Subject%')::int AS hooks,
              (SELECT count(*) FROM data_requests WHERE subject_name = 'Ama Subject' OR export IS NOT NULL AND customer_id = $2)::int AS requests`,
      [email, cust.data.id])).rows[0]);
    assert.deepEqual(leftovers, { audit: 0, hooks: 0, requests: 0 });
    assert.equal((await api(`/customers/${cust.data.id}`, 'PUT', { name: 'Back again', phone })).status, 409);
    assert.equal((await api('/data-requests', 'POST', { kind: 'deletion', customer_id: cust.data.id })).status, 409);
    assert.ok((await api('/audit?action=data_request.')).data.some((r) => r.action === 'data_request.customer_erased'));

    // Nothing held: rejected with a reason. Deadlines: one reminder.
    const unknown = (await api('/data-requests', 'POST', { kind: 'access', subject_name: 'Someone Else', subject_contact: 'x@example.test' })).data;
    assert.equal((await api(`/data-requests/${unknown.id}/complete`, 'POST')).status, 400);
    const late = (await api('/data-requests', 'POST', { kind: 'deletion', subject_name: 'Late Person' })).data;
    await adminPool.query("UPDATE data_requests SET due_at = now() + interval '3 days' WHERE id = $1", [late.id]);
    const before = outbox.length;
    await dataRequestHousekeeping();
    assert.ok(outbox.slice(before).some((m) => m.to === A.email && /due/.test(m.subject)));
    const after = outbox.length;
    await dataRequestHousekeeping();
    assert.equal(outbox.slice(after).filter((m) => m.to === A.email).length, 0, 'reminded once');
    assert.equal((await api(`/data-requests/${unknown.id}/reject`, 'POST', { reason: 'We hold no data about this person' })).data.status, 'rejected');
    await api(`/data-requests/${late.id}/reject`, 'POST', { reason: 'Test tidy-up' });
  } finally {
    if (hook.data?.id) await api(`/webhook-endpoints/${hook.data.id}`, 'DELETE');
  }
});

test('impersonation: reason, owner notice, refused actions, everything recorded, ends and expires', async () => {
  const adminEmail = `padmin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Test Admin', true, now()) ON CONFLICT (email) DO NOTHING`, [adminEmail, await bcrypt.hash('admin-pass-1', 4)]);
  const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
  const p = (path, method = 'GET', body) => call(`/platform${path}`, { token: admin, method, body });
  assert.notEqual((await call('/platform/impersonations', { token: A.token })).status, 200, 'tenants cannot');
  const members = (await p(`/tenants/${A.id}/members`)).data;
  const owner = members.find((m) => m.email === A.email);
  assert.ok(owner);
  const reason = 'Ticket 77: receipts missing the tax line';
  assert.equal((await p('/impersonations', 'POST', { tenant_id: A.id, member_id: owner.id, reason: 'help' })).status, 400, 'needs a real reason');
  assert.equal((await p('/impersonations', 'POST', { tenant_id: A.id, member_id: owner.id, reason, minutes: 120 })).status, 400, 'time-limited');
  assert.equal((await p('/impersonations', 'POST', { tenant_id: B.id, member_id: owner.id, reason })).status, 404, 'member of that business only');

  const mails = outbox.length;
  const start = await p('/impersonations', 'POST', { tenant_id: A.id, member_id: owner.id, reason, minutes: 15 });
  assert.equal(start.status, 201, JSON.stringify(start.data));
  const imp = start.data.impersonation;
  const token = start.data.token;
  assert.ok(new Date(imp.expires_at) - Date.now() <= 15 * 60_000 + 5_000);
  const notice = outbox.slice(mails).find((m) => m.to === A.email);
  assert.ok(notice, 'the owner is told');
  assert.match(notice.text, /Ticket 77/);

  const as = (path, method = 'GET', body) => call(path, { token, method, body });
  const me = (await as('/auth/me')).data;
  assert.equal(me.impersonation.reason, reason);
  assert.match(me.user.name, /\(support\) as /);
  assert.equal((await as('/products')).status, 200);
  const made = await as('/customers', 'POST', { name: 'Support Test', phone: `+233 55 ${Date.now() % 10_000_000}`, force: true });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const entry = await withTenant(A.id, async (c) => (await c.query(
    "SELECT actor_name, impersonation_id FROM audit_log WHERE action = 'customer.created' AND entity_id = $1", [made.data.id])).rows[0]);
  assert.match(entry.actor_name, /^Test Admin \(support\) as /);
  assert.equal(entry.impersonation_id, imp.id);

  // Things that would take over the account or move money or data out are refused.
  for (const [path, method, body] of [['/billing/subscribe', 'POST', { plan_code: 'enterprise' }], ['/api-keys', 'POST', { name: 'x', permissions: ['sales.view'] }],
    ['/auth/pin', 'POST', { pin: '4321' }], ['/auth/mfa/setup', 'POST'], ['/customers/export/marketing.csv', 'GET'], ['/staff', 'POST', { name: 'x' }]]) {
    assert.equal((await as(path, method, body)).status, 403, `${method} ${path}`);
  }
  await new Promise((r) => setTimeout(r, 100)); // the request log is written after each response
  const actions = (await p(`/impersonations/${imp.id}/actions`)).data;
  assert.ok(actions.some((a) => a.method === 'POST' && a.path === '/api/customers' && a.status === 201));
  assert.ok(actions.some((a) => a.path === '/api/billing/subscribe' && a.status === 403), 'refused requests are recorded too');
  const listed = (await p('/impersonations')).data.find((r) => r.id === imp.id);
  assert.equal(listed.state, 'active');
  assert.ok(listed.requests >= 9);

  // The agent ends it; the token stops working.
  assert.equal((await as('/auth/impersonation/end', 'POST')).status, 204);
  assert.equal((await as('/products')).status, 401);
  assert.equal((await p('/impersonations')).data.find((r) => r.id === imp.id).state, 'ended');

  // A session that runs out of time stops working by itself.
  const second = (await p('/impersonations', 'POST', { tenant_id: A.id, member_id: owner.id, reason, minutes: 5 })).data;
  assert.equal((await call('/products', { token: second.token })).status, 200);
  await adminPool.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE impersonation_id = $1", [second.impersonation.id]);
  assert.equal((await call('/products', { token: second.token })).status, 401);
  // And the platform team can end one.
  const third = (await p('/impersonations', 'POST', { tenant_id: A.id, member_id: owner.id, reason })).data;
  assert.equal((await p(`/impersonations/${third.impersonation.id}/end`, 'POST')).status, 200);
  assert.equal((await call('/products', { token: third.token })).status, 401);

  const log = (await call('/audit?action=support.', { token: A.token })).data.map((r) => r.action);
  assert.ok(log.includes('support.impersonation_started') && log.includes('support.impersonation_ended'), 'the business can see it');
});

test('feature flags: override beats plan beats default, enforced on the server, no redeploy', async () => {
  const adminEmail = `padmin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Test Admin', true, now()) ON CONFLICT (email) DO NOTHING`, [adminEmail, await bcrypt.hash('admin-pass-1', 4)]);
  const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
  const p = (path, method = 'GET', body) => call(`/platform${path}`, { token: admin, method, body });
  const features = async () => (await call('/auth/me', { token: A.token })).data.features;
  assert.notEqual((await call('/platform/flags', { token: A.token })).status, 200);
  const plan = (await call('/auth/me', { token: A.token })).data.tenant.plan_code;
  const key = (await call('/api-keys', { token: A.token, method: 'POST', body: { name: 'Flag test', permissions: ['sales.view'] } })).data.key;
  const v1 = async () => (await fetch(`${base}/api/v1/sales`, { headers: { Authorization: `Bearer ${key}` } })).status;
  try {
    let f = await features();
    assert.equal(f.table_service, true, 'on by default');
    assert.equal(f.scheduled_reports, plan === 'enterprise');
    assert.equal(await v1(), 200);

    // Off for one business: the API and its settings are refused at once.
    assert.equal((await p(`/flags/public_api/tenants/${A.id}`, 'PUT', { enabled: false, note: 'test' })).status, 200);
    assert.equal((await features()).public_api, false);
    assert.equal(await v1(), 403);
    assert.equal((await call('/api-keys', { token: A.token })).status, 403);
    assert.equal((await call(`/platform/flags/public_api/tenants/${A.id}`, { token: admin, method: 'DELETE' })).status, 204);
    assert.equal(await v1(), 200);

    // By plan, and a business override beats the plan.
    assert.equal((await p('/flags/scheduled_reports', 'PUT', { plan_codes: [plan] })).status, 200);
    assert.equal((await features()).scheduled_reports, true);
    const listed = (await p('/flags')).data.flags.find((x) => x.key === 'scheduled_reports');
    assert.ok(listed.enabled_for >= 1);
    await p(`/flags/scheduled_reports/tenants/${A.id}`, 'PUT', { enabled: false });
    assert.equal((await features()).scheduled_reports, false);
    assert.equal((await p('/flags/scheduled_reports', 'PUT', { plan_codes: ['nope'] })).status, 400);

    // Another server changing the table directly is seen within the cache time.
    await adminPool.query("UPDATE feature_flags SET default_enabled = false WHERE key = 'table_service'");
    await new Promise((r) => setTimeout(r, 5_200));
    assert.equal((await features()).table_service, false);
    assert.equal((await call('/tables/floor', { token: A.token })).status, 403);

    // New flags start off; bad keys are refused; the business sees overrides in its audit log.
    assert.equal((await p('/flags', 'POST', { key: `t_${run}`, description: 'test' })).data.default_enabled, false);
    assert.equal((await p('/flags', 'POST', { key: 'Bad Key' })).status, 400);
    assert.equal((await p(`/flags/t_${run}`, 'DELETE')).status, 204);
    assert.ok((await call('/audit?action=feature.', { token: A.token })).data.some((r) => r.action === 'feature.set'));
  } finally {
    await adminPool.query("UPDATE feature_flags SET default_enabled = true WHERE key = 'table_service'");
    await adminPool.query("UPDATE feature_flags SET plan_codes = '{enterprise}' WHERE key = 'scheduled_reports'");
    await adminPool.query('DELETE FROM feature_flag_overrides WHERE tenant_id = $1', [A.id]);
    await call(`/platform/flags/scheduled_reports`, { token: admin, method: 'PUT', body: {} }); // clears this server's cache
  }
});

// Reads the files out of a .zip (enough for the archives we make).
function unzipped(buf) {
  const files = {};
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.toString('utf8', at + 30, at + 30 + nameLen);
    const start = at + 30 + nameLen + extra;
    files[name.split('/').pop()] = zlib.inflateRawSync(buf.subarray(start, start + size)).toString('utf8');
    at = start + size;
  }
  return files;
}

test('account: full export as JSON and CSV, closure with a 30-day recovery window, then deletion', async () => {
  const D = { slug: `test-d-${run}`, email: `owner-d-${run}@example.test` };
  await signup(D);
  const api = (path, method = 'GET', body, token = D.token) => call(path, { token, method, body });
  assert.equal((await api('/staff', 'POST', { email: `cashier-d-${run}@example.test`, full_name: 'Dee Cashier', role: 'cashier', pin: '5555' })).status, 201);
  const cashier = (await pinSwitch(D, '5555')).data.token;
  await api('/customers', 'POST', { name: '=HYPERLINK("http://x")', phone: '+233 20 000 1111', force: true });
  await api('/inventory/adjustments', 'POST', { store_id: D.store, product_id: D.product, qty: -1, reason: 'damaged' });
  await api('/api-keys', 'POST', { name: 'Export test', permissions: ['sales.view'] });

  // Export: owners only, everything except secrets.
  assert.equal((await call('/account/export', { token: cashier })).status, 403);
  const res = await fetch(`${base}/api/account/export?format=json`, { headers: { Authorization: `Bearer ${D.token}` } });
  assert.match(res.headers.get('content-disposition'), new RegExp(`${D.slug}-.*\\.json`));
  const raw = await res.text();
  const all = JSON.parse(raw);
  assert.equal(all.business[0].slug, D.slug);
  assert.equal(all.products.length, 1);
  assert.ok(all.memberships.some((m) => m.email === D.email));
  assert.equal(all.api_keys.length, 1);
  assert.ok(!/pin_hash|password_hash|key_hash|secret_enc/.test(raw), 'no secrets');
  const zipRes = await fetch(`${base}/api/account/export?format=csv`, { headers: { Authorization: `Bearer ${D.token}` } });
  assert.equal(zipRes.headers.get('content-type'), 'application/zip');
  const files = unzipped(Buffer.from(await zipRes.arrayBuffer()));
  assert.ok(files['sales.csv'] !== undefined && files['README.txt']);
  assert.match(files['customers.csv'], /"'=HYPERLINK\(""http:\/\/x""\)"/, 'formulas are defused');
  assert.match(files['stock_movements.csv'], /,-1,/, 'negative numbers stay numbers');

  // Closing needs the password and the business ID.
  assert.equal((await api('/account/close', 'POST', { confirm_slug: D.slug, password: 'wrong' })).status, 401);
  assert.equal((await api('/account/close', 'POST', { confirm_slug: 'nope', password: 'password123' })).status, 400);
  assert.equal((await api('/account/close', 'POST', { confirm_slug: D.slug, password: 'password123' }, cashier)).status, 403);
  const mails = outbox.length;
  const closed = await api('/account/close', 'POST', { confirm_slug: D.slug, password: 'password123', reason: 'Testing' });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  const days = (new Date(closed.data.deletion_due_at) - Date.now()) / 86_400_000;
  assert.ok(days > 29.9 && days <= 30);
  assert.ok(outbox.slice(mails).some((m) => m.to === D.email && /has been closed/.test(m.subject)));
  assert.equal((await call('/products', { token: cashier })).status, 401, 'staff are signed out');
  assert.equal((await api('/products')).status, 403, 'the business is closed');
  assert.equal((await api('/auth/me')).data.tenant.closed_at != null, true);
  assert.equal((await api('/account/export')).status, 200, 'owners can still take their data');
  assert.equal((await call('/auth/login', { method: 'POST', body: { email: D.email, password: 'password123' } })).status, 200);
  const staffAgain = (await pinSwitch(D, '5555')).data.token;
  if (staffAgain) assert.equal((await call('/auth/me', { token: staffAgain })).status, 403);

  // Reopened within the window, everything works again.
  assert.equal((await api('/account/reopen', 'POST')).status, 200);
  assert.equal((await api('/products')).status, 200);
  assert.equal((await api('/account/reopen', 'POST')).status, 409);

  // Closed again and left: a reminder a week before, then permanent deletion.
  D.token = (await call('/auth/login', { method: 'POST', body: { email: D.email, password: 'password123' } })).data.token;
  assert.equal((await api('/account/close', 'POST', { confirm_slug: D.slug, password: 'password123' })).status, 200);
  await adminPool.query("UPDATE tenants SET deletion_due_at = now() + interval '3 days' WHERE slug = $1", [D.slug]);
  const before = outbox.length;
  await purgeClosedAccounts();
  assert.ok(outbox.slice(before).some((m) => m.to === D.email && /permanently deleted on/.test(m.subject)));
  await adminPool.query("UPDATE tenants SET deletion_due_at = now() - interval '1 minute' WHERE slug = $1", [D.slug]);
  const r = await purgeClosedAccounts();
  assert.ok(r.deleted >= 1);
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM tenants WHERE slug = $1', [D.slug])).rows[0].n, 0);
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM deleted_accounts WHERE slug = $1', [D.slug])).rows[0].n, 1);
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM users WHERE email = ANY($1)', [[D.email, `cashier-d-${run}@example.test`]])).rows[0].n, 0,
    'their logins are deleted too');
  await adminPool.query('DELETE FROM deleted_accounts WHERE slug = $1', [D.slug]);
});

test('scheduled report emails: local-time schedules, PDF or CSV attached, unsubscribe link, behind a flag', async () => {
  const api = (path, method = 'GET', body, token = A.token) => call(path, { token, method, body });
  const q1 = async (sql, params) => (await adminPool.query(sql, params)).rows[0];
  // Next-run and period arithmetic, in the business's time zone.
  assert.equal((await q1("SELECT next_report_run('monthly', NULL, 28, 7, 'Africa/Accra', '2026-02-28 08:00Z')::text AS t")).t, '2026-03-28 07:00:00+00');
  assert.equal((await q1("SELECT next_report_run('daily', NULL, NULL, 7, 'America/New_York', '2026-07-01 12:00Z')::text AS t")).t, '2026-07-02 11:00:00+00');
  assert.equal((await q1("SELECT extract(isodow FROM next_report_run('weekly', 3, NULL, 9, 'UTC', now()))::int AS d")).d, 3);
  assert.deepEqual(await periodFor(adminPool, 'monthly', 'UTC', new Date('2026-03-05T10:00:00Z')), { from: '2026-02-01', to: '2026-02-28' });
  assert.deepEqual(await periodFor(adminPool, 'weekly', 'UTC', new Date('2026-03-05T10:00:00Z')), { from: '2026-02-26', to: '2026-03-04' });
  assert.deepEqual(await periodFor(adminPool, 'daily', 'Pacific/Auckland', new Date('2026-03-05T20:00:00Z')), { from: '2026-03-05', to: '2026-03-05' },
    'already the 6th in Auckland');

  const body = { report: 'sales_by_day', frequency: 'daily', hour: 7, format: 'pdf' };
  assert.equal((await api('/report-schedules', 'POST', body)).status, 403, 'not rolled out to this business yet');
  await adminPool.query(`INSERT INTO feature_flag_overrides (flag_key, tenant_id, enabled, note) VALUES ('scheduled_reports', $1, true, 'test')
                         ON CONFLICT (flag_key, tenant_id) DO UPDATE SET enabled = true`, [A.id]);
  invalidateFlags();
  try {
    const cashier = (await pinSwitch(A, '4321')).data.token;
    assert.equal((await api('/report-schedules', 'GET', null, cashier)).status, 403);
    const made = await api('/report-schedules', 'POST', body);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    assert.equal(new Date(made.data.next_run_at).getUTCHours(), 7);
    assert.ok(new Date(made.data.next_run_at) > new Date());
    assert.equal((await api('/report-schedules', 'POST', { ...body, frequency: 'weekly', weekday: 9 })).status, 400);
    const csv = (await api('/report-schedules', 'POST', { report: 'sales_by_product', frequency: 'weekly', weekday: 1, hour: 6, format: 'csv' })).data;

    // Send now: the PDF is attached, with an unsubscribe link.
    const n = outbox.length;
    const sent = await api(`/report-schedules/${made.data.id}/send`, 'POST');
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    const mail = outbox.slice(n).find((m) => m.to === A.email);
    assert.match(mail.subject, /Sales by day for/);
    assert.equal(mail.attachments[0].contentType, 'application/pdf');
    assert.equal(mail.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
    assert.match(mail.attachments[0].content.toString('latin1'), /%%EOF\n$/);
    const link = mail.text.match(/(http\S+\/api\/report-unsubscribe\/(\S+))/);
    assert.ok(link);
    assert.match(mail.headers['List-Unsubscribe'], /report-unsubscribe/);
    await api(`/report-schedules/${csv.id}/send`, 'POST');
    const csvMail = outbox.findLast((m) => m.to === A.email);
    assert.match(String(csvMail.attachments[0].content), /^label,qty,gross_cents/);

    // The job sends what is due once, and moves it on.
    await adminPool.query("UPDATE report_schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1", [made.data.id]);
    const before = outbox.length;
    await runScheduledReports();
    assert.equal(outbox.slice(before).filter((m) => m.to === A.email && /Sales by day/.test(m.subject)).length, 1);
    let row = await q1('SELECT * FROM report_schedules WHERE id = $1', [made.data.id]);
    assert.ok(row.last_sent_at && new Date(row.next_run_at) > new Date());
    const again = outbox.length;
    await runScheduledReports();
    assert.equal(outbox.slice(again).filter((m) => m.to === A.email && /Sales by day/.test(m.subject)).length, 0);

    // The link in the email stops it, without signing in.
    const res = await fetch(`${base}/api/report-unsubscribe/${link[2]}`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Unsubscribed/);
    assert.equal((await q1('SELECT active FROM report_schedules WHERE id = $1', [made.data.id])).active, false);
    assert.equal((await fetch(`${base}/api/report-unsubscribe/not-a-real-token-123456`)).status, 404);
    assert.equal((await fetch(`${base}/api/report-unsubscribe/${link[2]}`, { method: 'POST' })).status, 200, 'one-click works too');

    // If the feature is withdrawn, due emails are skipped with a reason.
    await adminPool.query('DELETE FROM feature_flag_overrides WHERE tenant_id = $1', [A.id]);
    invalidateFlags();
    await adminPool.query("UPDATE report_schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1", [csv.id]);
    await runScheduledReports();
    row = await q1('SELECT * FROM report_schedules WHERE id = $1', [csv.id]);
    assert.match(row.last_error, /not available/);
  } finally {
    await adminPool.query('DELETE FROM feature_flag_overrides WHERE tenant_id = $1', [A.id]);
    await adminPool.query('DELETE FROM report_schedules WHERE tenant_id = $1', [A.id]);
    invalidateFlags();
  }
});

// ---------------------------------------------------------------- US-605 stock counts

test('stock counts: blind full and cycle counts, scan entry, variance report with value, completion corrects stock', async () => {
  const E = { slug: `test-e-${run}`, email: `owner-e-${run}@example.test` };
  await signup(E);
  const api = (path, method = 'GET', body, token = E.token) => call(path, { token, method, body });
  const drinks = (await api('/categories', 'POST', { name: 'Cold drinks' })).data;
  const mk = async (name, sku, barcode, stock, extra = {}) => (await api('/products', 'POST', {
    name, sku, barcode, price: '5', cost: '2', opening_stock: stock, category_id: drinks.id, ...extra })).data.id;
  const cola = await mk('Cola', 'C-1', '5000001', 20);
  const water = await mk('Water', 'WA-1', '5000002', 10);
  const juice = await mk('Juice', 'J-1', '5000003', 4);
  await mk('Old soda', 'OS-1', '5000004', 3, { active: false });
  const stockOf = async (id) => (await api(`/inventory?store_id=${E.store}`)).data.rows.find((r) => r.id === id)?.qty;

  // Cycle count of one category; the widget is not in it, the inactive product neither.
  const cycle = await api('/stock-counts', 'POST', { store_id: E.store, kind: 'cycle', category_id: drinks.id, name: 'Drinks check' });
  assert.equal(cycle.status, 201, JSON.stringify(cycle.data));
  assert.equal(cycle.data.lines, 3);
  assert.equal((await api('/stock-counts', 'POST', { store_id: E.store, kind: 'full' })).status, 409, 'one count at a time per store');

  // Blind: counters do not see expected quantities.
  const blind = await api(`/stock-counts/${cycle.data.id}`);
  assert.ok(blind.data.items.every((i) => !('expected_qty' in i)));

  // Scanning adds one each time; typing sets the number.
  for (let i = 0; i < 3; i++) assert.equal((await api(`/stock-counts/${cycle.data.id}/lines`, 'PUT', { lines: [{ barcode: '5000002', qty: 1, mode: 'add' }] })).status, 200);
  assert.equal((await api(`/stock-counts/${cycle.data.id}/lines`, 'PUT', { lines: [{ product_id: cola, qty: 18 }, { barcode: 'J-1', qty: 6 }] })).status, 200);
  assert.equal((await api(`/stock-counts/${cycle.data.id}/lines`, 'PUT', { lines: [{ product_id: E.product, qty: 1 }] })).status, 400, 'not in this count');
  assert.equal((await api(`/stock-counts/${cycle.data.id}/lines`, 'PUT', { lines: [{ barcode: 'nope', qty: 1 }] })).status, 404);

  // A sale after counting does not become a variance.
  assert.equal((await api('/shifts/open', 'POST', { register_id: E.register, opening_float_cents: 0 })).status, 201);
  const sale = await api('/sales', 'POST', { register_id: E.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: cola, qty: 1 }], payments: [{ method: 'cash', amount_cents: 1000 }] });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));

  // Printable sheet.
  const sheet = await fetch(`${base}/api/stock-counts/${cycle.data.id}/sheet`, { headers: { Authorization: `Bearer ${E.token}` } });
  assert.equal(sheet.headers.get('content-type'), 'application/pdf');
  const pdf = Buffer.from(await sheet.arrayBuffer()).toString('latin1');
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /Water/);
  assert.ok(!/Expected/.test(pdf), 'a blind sheet hides expected quantities');

  const rep = (await api(`/stock-counts/${cycle.data.id}/report`)).data;
  const byName = Object.fromEntries(rep.rows.map((r) => [r.label, r]));
  assert.deepEqual([byName.Cola.variance, byName.Water.variance, byName.Juice.variance], [-2, -7, 2]);
  assert.equal(rep.totals.shrinkage_cents, 1800);
  assert.equal(rep.totals.overage_cents, 400);
  assert.equal(rep.totals.net_value_cents, -1400);
  assert.equal(rep.totals.accuracy_pct, 0);

  const csv = await fetch(`${base}/api/stock-counts/${cycle.data.id}/report?format=csv`, { headers: { Authorization: `Bearer ${E.token}` } });
  assert.match(await csv.text(), /Water,WA-1,Cold drinks,10,3,-7,2\.00,-14\.00/);

  assert.equal((await api(`/stock-counts/${cycle.data.id}/complete`, 'POST', { uncounted: 'zero' })).status, 400, 'only full counts zero');
  const done = await api(`/stock-counts/${cycle.data.id}/complete`, 'POST', {});
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual([await stockOf(cola), await stockOf(water), await stockOf(juice)], [17, 3, 6], 'sale during the count kept');
  const moves = (await api(`/inventory/movements?product_id=${water}`)).data;
  assert.equal(moves[0].reason, 'count');
  assert.equal(moves[0].note, 'Drinks check');
  assert.equal((await api(`/stock-counts/${cycle.data.id}/lines`, 'PUT', { lines: [{ product_id: cola, qty: 1 }] })).status, 409, 'closed');

  // Full, non-blind count; uncounted products set to zero.
  const full = await api('/stock-counts', 'POST', { store_id: E.store, kind: 'full', blind: false });
  assert.equal(full.data.lines, 4);
  const open = await api(`/stock-counts/${full.data.id}`);
  assert.equal(open.data.items.find((i) => i.product_id === cola).expected_qty, 17, 'visible when not blind');
  await api(`/stock-counts/${full.data.id}/lines`, 'PUT', { lines: [{ product_id: cola, qty: 17 }, { product_id: water, qty: 3 }] });
  const fin = (await api(`/stock-counts/${full.data.id}/complete`, 'POST', { uncounted: 'zero' })).data;
  assert.equal(fin.count.uncounted, 'zero');
  assert.deepEqual([await stockOf(juice), await stockOf(E.product)], [0, 0]);
  assert.equal(fin.totals.shrinkage_cents, 6 * 200 + 100 * 400);

  // Cancel leaves stock alone; access is limited.
  const third = await api('/stock-counts', 'POST', { store_id: E.store, kind: 'cycle', product_ids: [cola] });
  await api(`/stock-counts/${third.data.id}/lines`, 'PUT', { lines: [{ product_id: cola, qty: 99 }] });
  assert.equal((await api(`/stock-counts/${third.data.id}/cancel`, 'POST')).status, 204);
  assert.equal(await stockOf(cola), 17);
  assert.equal((await api('/stock-counts')).data.length, 3);
  assert.equal((await call(`/stock-counts/${cycle.data.id}`, { token: A.token })).status, 404, 'other businesses cannot see it');
  assert.equal((await api('/staff', 'POST', { email: `cashier-e-${run}@example.test`, full_name: 'Eve Cashier', role: 'cashier', pin: '6666' })).status, 201);
  const cashier = (await pinSwitch(E, '6666')).data.token;
  assert.equal((await call('/stock-counts', { token: cashier })).status, 403);
});

// ---------------------------------------------------------------- US-606 stock transfers

test('stock transfers: dispatch takes stock out, in transit is visible and not sellable, receive adds what arrived', async () => {
  const F = { slug: `test-f-${run}`, email: `owner-f-${run}@example.test` };
  await signup(F);
  await adminPool.query("UPDATE tenants SET plan_code = 'growth' WHERE id = $1", [F.id]);
  const api = (path, method = 'GET', body, token = F.token) => call(path, { token, method, body });
  const north = (await api('/stores', 'POST', { name: 'North' })).data.id;
  const tea = (await api('/products', 'POST', { name: 'Tea', sku: 'T-1', price: '3', cost: '1.50', opening_stock: 30 })).data.id;
  const inv = async (store) => Object.fromEntries((await api(`/inventory?store_id=${store}`)).data.rows.map((r) => [r.sku, r]));

  assert.equal((await api('/stock-transfers', 'POST', { from_store_id: F.store, to_store_id: F.store, lines: [{ product_id: tea, qty: 1 }] })).status, 400);
  const draft = await api('/stock-transfers', 'POST', { from_store_id: F.store, to_store_id: north, note: 'Weekend',
    lines: [{ product_id: tea, qty: 25 }, { product_id: F.product, qty: 10 }] });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(draft.data.transfer_no, 'TR-0001');
  assert.equal(draft.data.value_cents, 25 * 150 + 10 * 400);
  assert.equal((await inv(F.store))['T-1'].qty, 30, 'a draft moves nothing');
  assert.equal((await api(`/stock-transfers/${draft.data.id}/receive`, 'POST', {})).status, 409, 'dispatch first');

  // More than the store has: refused, nothing moves.
  const tooMuch = await api(`/stock-transfers/${draft.data.id}`, 'PUT', { from_store_id: F.store, to_store_id: north,
    lines: [{ product_id: tea, qty: 31 }] });
  assert.equal(tooMuch.status, 200);
  assert.equal((await api(`/stock-transfers/${draft.data.id}/dispatch`, 'POST')).status, 409);
  assert.equal((await inv(F.store))['T-1'].qty, 30);
  await api(`/stock-transfers/${draft.data.id}`, 'PUT', { from_store_id: F.store, to_store_id: north,
    lines: [{ product_id: tea, qty: 25 }, { product_id: F.product, qty: 10 }] });

  const sent = await api(`/stock-transfers/${draft.data.id}/dispatch`, 'POST');
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.status, 'in_transit');
  assert.equal((await api(`/stock-transfers/${draft.data.id}`, 'PUT', { from_store_id: F.store, to_store_id: north, lines: [{ product_id: tea, qty: 1 }] })).status, 409);
  const src = await inv(F.store);
  const dst = await inv(north);
  assert.deepEqual([src['T-1'].qty, src['T-1'].outgoing, dst['T-1'].qty, dst['T-1'].incoming], [5, 25, 0, 25], 'in transit: visible, in neither store');
  assert.equal((await api(`/inventory?store_id=${north}`)).data.totals.incoming, 35);
  const transit = (await api(`/stock-transfers/in-transit?store_id=${north}`)).data;
  assert.equal(transit.find((r) => r.product_id === tea).incoming, 25);

  // Not sellable: the sending till only has what is left.
  assert.equal((await api('/shifts/open', 'POST', { register_id: F.register, opening_float_cents: 0 })).status, 201);
  const sale = await api('/sales', 'POST', { register_id: F.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: tea, qty: 6 }], payments: [{ method: 'cash', amount_cents: 5000 }] });
  assert.equal(sale.status, 409);
  assert.match(sale.data.error, /Only 5 of "Tea" left/);

  // Receive with a shortfall: a note is required; only what arrived is added.
  const recv = (body) => api(`/stock-transfers/${draft.data.id}/receive`, 'POST', body);
  assert.equal((await recv({ lines: [{ product_id: tea, qty_received: 23 }] })).status, 400, 'shortfall needs a note');
  assert.equal((await recv({ lines: [{ product_id: tea, qty_received: 26 }] })).status, 400, 'more than sent');
  const got = await recv({ lines: [{ product_id: tea, qty_received: 23 }], note: 'Two boxes crushed in the van' });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assert.equal(got.data.units_received, 33);
  const after = await inv(north);
  assert.deepEqual([after['T-1'].qty, after['W-1'].qty, after['T-1'].incoming], [23, 10, 0]);
  const moves = (await api(`/inventory/movements?product_id=${tea}&store_id=${north}`)).data;
  assert.equal(moves[0].reason, 'transfer_in');
  assert.match(moves[0].note, /TR-0001 from/);
  assert.equal((await recv({})).status, 409, 'received once');

  // Cancelling in transit returns the stock.
  const second = await api('/stock-transfers', 'POST', { from_store_id: north, to_store_id: F.store, lines: [{ product_id: tea, qty: 3 }] });
  assert.equal(second.data.transfer_no, 'TR-0002');
  await api(`/stock-transfers/${second.data.id}/dispatch`, 'POST');
  assert.equal((await inv(north))['T-1'].qty, 20);
  const cancelled = await api(`/stock-transfers/${second.data.id}/cancel`, 'POST');
  assert.equal(cancelled.data.status, 'cancelled');
  assert.equal((await inv(north))['T-1'].qty, 23);
  assert.equal((await api(`/stock-transfers/${second.data.id}/cancel`, 'POST')).status, 409);

  assert.equal((await api('/stock-transfers?status=received')).data.length, 1);
  assert.equal((await call(`/stock-transfers/${draft.data.id}`, { token: A.token })).status, 404, 'other businesses cannot see it');
});

// ---------------------------------------------------------------- US-705 campaigns

test('campaigns: segments by last visit and spend, consenting customers only, delivery statistics', async () => {
  const G = { slug: `test-g-${run}`, email: `owner-g-${run}@example.test` };
  await signup(G);
  const api = (path, method = 'GET', body, token = G.token) => call(path, { token, method, body });
  assert.equal((await api('/shifts/open', 'POST', { register_id: G.register, opening_float_cents: 0 })).status, 201);
  const customer = async (name, contact, consent) => {
    const r = await api('/customers', 'POST', { name, ...contact, marketing_consent: consent, force: true });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  const buy = async (customerId, qty, daysAgo) => {
    const r = await api('/sales', 'POST', { register_id: G.register, idempotency_key: crypto.randomUUID(), customer_id: customerId,
      lines: [{ product_id: G.product, qty }], payments: [{ method: 'cash', amount_cents: qty * 1100 }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    await adminPool.query("UPDATE sales SET sold_at = now() - make_interval(days => $2) WHERE id = $1", [r.data.id, daysAgo]);
  };
  const ama = await customer('Ama Lapsed', { email: `ama-${run}@example.test` }, true);
  const kofi = await customer('Kofi Lapsed', { email: `kofi-${run}@example.test` }, false);   // no consent
  const esi = await customer('Esi Recent', { email: `esi-${run}@example.test` }, true);
  const yaw = await customer('Yaw Bounce', { email: `yaw-${run}@nowhere.invalid` }, true);
  const abena = await customer('Abena Sms', { phone: '+233 24 412 3456' }, true);
  const short = await customer('Email Only', { email: `only-${run}@example.test` }, true);
  await buy(ama, 5, 60); await buy(ama, 3, 45);   // 88.00 over 2 visits, last 45 days ago
  await buy(kofi, 10, 50);
  await buy(esi, 1, 2);
  await buy(yaw, 2, 40);
  await buy(abena, 4, 70);
  await buy(short, 1, 90);

  // Segment: not seen for 30 days and spent at least 20.00. Kofi matches but never agreed.
  const seg = { not_visited_for_days: 30, min_spend_cents: 2000 };
  const pv = (await api('/campaigns/preview', 'POST', { channel: 'email', segment: seg })).data;
  assert.deepEqual([pv.matching, pv.no_consent, pv.unreachable, pv.recipients], [4, 1, 1, 2], JSON.stringify(pv));
  assert.match(pv.segment_text, /not visited for 30 days, spent at least 20\.00/);
  assert.equal((await api('/campaigns/preview', 'POST', { channel: 'email', segment: { visited_within_days: 10, not_visited_for_days: 30 } })).status, 400);
  const recent = (await api('/campaigns/preview', 'POST', { channel: 'email', segment: { visited_within_days: 7 } })).data;
  assert.deepEqual(recent.sample.map((x) => x.name), ['Esi Recent']);

  assert.equal((await api('/campaigns', 'POST', { name: 'x', channel: 'email', body: 'Hi' })).status, 400, 'email needs a subject');
  const email = await api('/campaigns', 'POST', { name: 'We miss you', channel: 'email', subject: '{{first_name}}, come back',
    body: 'Hi {{first_name}}, you have {{points}} points at {{business}}.', segment: seg });
  assert.equal(email.status, 201, JSON.stringify(email.data));
  const draft = (await api(`/campaigns/${email.data.id}`)).data;
  assert.equal(draft.preview.recipients, 2);
  assert.match(draft.example.text, /Hi Ama, you have 120 points at Test test-g-/);

  // Scheduled for later; Ama opts out before it goes: skipped, not sent.
  assert.equal((await api(`/campaigns/${email.data.id}/send`, 'POST', { send_at: '2001-01-01T00:00:00Z' })).status, 400);
  const sent = await api(`/campaigns/${email.data.id}/send`, 'POST', { send_at: new Date(Date.now() + 3_600_000).toISOString() });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.deepEqual([sent.data.recipients, sent.data.status], [2, 'scheduled']);
  assert.equal((await api(`/campaigns/${email.data.id}/send`, 'POST')).status, 409, 'sent once');
  await deliverCampaigns();
  assert.equal((await api(`/campaigns/${email.data.id}`)).data.stats.queued, 2, 'not before its time');
  await api(`/customers/${ama}/consent`, 'POST', { consented: false });
  await adminPool.query("UPDATE campaigns SET sent_at = now() - interval '1 minute' WHERE id = $1", [email.data.id]);
  await deliverCampaigns();
  let d = (await api(`/campaigns/${email.data.id}`)).data;
  assert.equal(d.status, 'sent');
  assert.deepEqual([d.stats.recipients, d.stats.delivered, d.stats.failed, d.stats.skipped], [2, 0, 1, 1], JSON.stringify(d.stats));
  assert.equal(d.messages.find((m) => m.name === 'Ama Lapsed').error, 'Consent withdrawn before sending');
  assert.equal(d.messages.find((m) => m.name === 'Yaw Bounce').status, 'bounced');
  assert.ok(!outbox.some((m) => m.to === `ama-${run}@example.test` && m.subject.includes('come back')));

  // Ama agrees again; a second email goes, with a working opt-out link.
  await api(`/customers/${ama}/consent`, 'POST', { consented: true });
  const again = (await api('/campaigns', 'POST', { name: 'Second try', channel: 'email', subject: 'Hello {{name}}', body: 'Come in', segment: { min_visits: 2 } })).data;
  await api(`/campaigns/${again.id}/send`, 'POST');
  await deliverCampaigns();
  const mail = outbox.findLast((m) => m.to === `ama-${run}@example.test`);
  assert.equal(mail.subject, 'Hello Ama Lapsed');
  assert.match(mail.headers['List-Unsubscribe'], /campaign-unsubscribe/);
  const token = mail.text.match(/campaign-unsubscribe\/([\w-]+)/)[1];
  // She comes back and buys within the fortnight.
  await buy(ama, 2, 0);
  d = (await api(`/campaigns/${again.id}`)).data;
  assert.deepEqual([d.stats.delivered, d.stats.delivery_rate_pct, d.stats.returned], [1, 100, 1]);
  assert.equal(d.stats.revenue_cents, 2200);

  const unsub = await fetch(`${base}/api/campaign-unsubscribe/${token}`);
  assert.equal(unsub.status, 200);
  assert.match(await unsub.text(), /will not send you marketing/);
  const profile = (await api(`/customers/${ama}`)).data;
  assert.equal(profile.marketing_consent, false);
  assert.equal(profile.consent_history[0].source, 'unsubscribe_link');
  assert.equal((await api(`/campaigns/${again.id}`)).data.stats.unsubscribed, 1);
  assert.equal((await fetch(`${base}/api/campaign-unsubscribe/not-a-real-token-at-all`)).status, 404);

  // SMS: only customers with a usable number; the provider rejects bad ones.
  const sms = (await api('/campaigns', 'POST', { name: 'Text', channel: 'sms', body: 'Hi {{first_name}}! 2-for-1 today.', segment: { not_visited_for_days: 60 } })).data;
  await api(`/campaigns/${sms.id}/send`, 'POST');
  await deliverCampaigns();
  d = (await api(`/campaigns/${sms.id}`)).data;
  assert.deepEqual(d.messages.map((m) => m.name), ['Abena Sms'], 'a customer with no mobile number is not reachable by SMS');
  const text = smsOutbox.findLast((m) => m.to === '+233 24 412 3456');
  assert.match(text.text, /^Hi Abena! 2-for-1 today\.\nOpt out: http/);

  // Erased customers never appear; cashiers cannot run campaigns.
  assert.equal((await api('/staff', 'POST', { email: `cashier-g-${run}@example.test`, full_name: 'Gee Cashier', role: 'cashier', pin: '7777' })).status, 201);
  const cashier = (await pinSwitch(G, '7777')).data.token;
  assert.equal((await call('/campaigns', { token: cashier })).status, 403);
  assert.equal((await call(`/campaigns/${sms.id}`, { token: A.token })).status, 404);
});

// ---------------------------------------------------------------- US-806 store comparison & forecast

test('forecast maths: same weekday average, capped trend, backtest, staffing and stock cover', () => {
  const day = (i) => new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString().slice(0, 10); // 2026-01-05 is a Monday
  const flat = Array.from({ length: 56 }, (_, i) => ({ day: day(i), net_cents: i % 7 === 0 ? 10000 : 5000, transactions: i % 7 === 0 ? 20 : 10 }));
  assert.equal(trendFactor(flat), 1);
  const f = forecastDays(flat, { start: day(56), horizon: 7 });
  assert.deepEqual(f.days.map((d) => d.net_cents), [10000, 5000, 5000, 5000, 5000, 5000, 5000]);
  assert.equal(f.days[0].transactions, 20);
  assert.equal(f.days[0].low_cents, 10000, 'no spread when every Monday was the same');
  assert.equal(backtest([...flat, ...Array.from({ length: 7 }, (_, i) => ({ day: day(56 + i), net_cents: i === 0 ? 10000 : 5000, transactions: 1 }))]).accuracy_pct, 100);

  // Sales doubled over the last four weeks: the trend is capped at +25%, applied at half weight.
  const growing = flat.map((r, i) => (i >= 28 ? { ...r, net_cents: r.net_cents * 2 } : r));
  assert.equal(trendFactor(growing), 1.125);
  // Recent weeks weigh more: weights 5..8 on the doubled Mondays out of 1..8.
  const monday = forecastDays(growing, { start: day(56), horizon: 1 }).days[0].net_cents;
  assert.equal(monday, Math.round(((10000 * 10 + 20000 * 26) / 36) * 1.125));

  const staff = staffingGuide([{ weekday: 1, hour: 12, transactions: 240 }, { weekday: 1, hour: 9, transactions: 2 }], { weeks: 8, perStaffHour: 20 });
  assert.deepEqual(staff[1].hours, [{ hour: 12, expected_transactions: 30, staff: 2 }], 'quiet hours below half a sale are left out');
  assert.equal(staff[1].peak.hour, 12);

  const [p] = stockCover([{ id: 'x', qty: 10, incoming: 0, sold: 28, reorder_point: 5 }], { horizon: 14 });
  assert.deepEqual([p.daily_rate, p.days_of_cover, p.runs_out, p.forecast_units, p.suggested_order], [1, 10, true, 14, 9]);
});

test('store comparison and forecast: same metrics per store against the previous period; forecast from history', async () => {
  const H = { slug: `test-h-${run}`, email: `owner-h-${run}@example.test` };
  await signup(H);
  await adminPool.query("UPDATE tenants SET plan_code = 'growth' WHERE id = $1", [H.id]);
  const api = (path, method = 'GET', body, token = H.token) => call(path, { token, method, body });
  const east = (await api('/stores', 'POST', { name: 'East' })).data.id;
  await api('/inventory/adjustments', 'POST', { store_id: H.store, product_id: H.product, reason: 'received', qty: 500 });
  assert.equal((await api('/shifts/open', 'POST', { register_id: H.register, opening_float_cents: 0 })).status, 201);
  const sell = async (qty, daysAgo, store = H.store) => {
    const r = await api('/sales', 'POST', { register_id: H.register, idempotency_key: crypto.randomUUID(),
      lines: [{ product_id: H.product, qty }], payments: [{ method: 'cash', amount_cents: qty * 1100 }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    await adminPool.query("UPDATE sales SET sold_at = date_trunc('day', now()) + interval '12 hours' - make_interval(days => $2), store_id = $3 WHERE id = $1",
      [r.data.id, daysAgo, store]);
  };
  // Eight weeks of history: one sale of 2 a day at the main store, and East sells 1 on its days.
  for (let d = 1; d <= 63; d++) await sell(2, d);
  for (let d = 1; d <= 14; d += 2) await sell(1, d, east);
  await sell(1, 20, east);

  await adminPool.query("UPDATE shifts SET opened_at = now() - interval '3 days' WHERE register_id = $1", [H.register]);
  const today = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10); // a full week, ending yesterday
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const r = (await api(`/reports/stores?from=${from}&to=${today}`)).data;
  assert.equal(r.stores.length, 2);
  const [main, e] = r.stores;
  assert.equal(main.rank, 1);
  assert.equal(main.transactions, 7);
  assert.equal(main.net_cents, 7 * 2200);
  assert.equal(main.avg_basket_cents, 2200);
  assert.equal(main.items_per_sale, 2);
  assert.equal(main.margin_pct, 60, '(10 − 4) / 10 per widget');
  assert.equal(main.change_pct.net_cents, 0, 'the same as the week before');
  assert.equal(e.transactions, 4);
  assert.equal(e.share_pct, Math.round((1000 * 4 * 1100) / (7 * 2200 + 4 * 1100)) / 10);
  assert.equal(e.change_pct.transactions, Math.round((1000 * (4 - 3)) / 3) / 10);
  assert.ok(main.shift_hours > 0, 'shift hours count toward sales per shift hour');
  const csv = await fetch(`${base}/api/reports/stores?from=${from}&to=${today}&format=csv`, { headers: { Authorization: `Bearer ${H.token}` } });
  assert.match(await csv.text(), /^rank,store,net_sales,change_pct,share_pct/);

  const f = (await api(`/reports/forecast?store_id=${H.store}&days=7`)).data;
  assert.equal(f.days.length, 7);
  assert.ok(f.days.every((d) => d.net_cents === 2200 && d.transactions === 1), JSON.stringify(f.days));
  assert.equal(f.trend_pct, 0);
  assert.equal(f.accuracy.accuracy_pct, 100);
  assert.equal(f.total_net_cents, 7 * 2200);
  assert.equal(f.staffing.find((g) => g.weekday === new Date().getUTCDay()).hours[0].hour, 12);
  const widget = f.stock.find((p) => p.id === H.product);
  assert.equal(widget.daily_rate, 2);
  assert.equal(widget.forecast_units, 14);
  assert.equal((await api('/reports/forecast?days=28')).data.days.length, 28, 'all stores');

  const cashier = await api('/staff', 'POST', { email: `cashier-h-${run}@example.test`, full_name: 'Hal Cashier', role: 'cashier', pin: '8888' });
  assert.equal(cashier.status, 201);
  assert.equal((await call('/reports/stores', { token: (await pinSwitch(H, '8888')).data.token })).status, 403);
});

// ---------------------------------------------------------------- US-1003 accounting export

test('accounting: balanced daily journal mapped to the chart of accounts, idempotent posting, corrections', async () => {
  const I = { slug: `test-i-${run}`, email: `owner-i-${run}@example.test` };
  await signup(I);
  const api = (path, method = 'GET', body, token = I.token) => call(path, { token, method, body });
  assert.equal((await api('/shifts/open', 'POST', { register_id: I.register, opening_float_cents: 0 })).status, 201);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const sell = async (qty, method) => {
    const r = await api('/sales', 'POST', { register_id: I.register, idempotency_key: crypto.randomUUID(),
      lines: [{ product_id: I.product, qty }], payments: [{ method, amount_cents: qty * 1100 }] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };
  const toYesterday = () => adminPool.query("UPDATE sales SET sold_at = sold_at - interval '1 day' WHERE tenant_id = $1 AND sold_at > now() - interval '1 hour'", [I.id]);
  const cashSale = await sell(2, 'cash');
  await sell(1, 'card');
  const refund = await api(`/sales/${cashSale.id}/refund`, 'POST', { register_id: I.register, method: 'cash', reason: 'Changed mind', restock: true,
    lines: [{ line_id: cashSale.lines[0].id, qty: 1 }] });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  await toYesterday();

  // Revenue for one category goes to its own account.
  const cat = (await api('/categories', 'POST', { name: 'Gadgets' })).data;
  const j = (await api(`/accounting/journal?store_id=${I.store}&date=${yesterday}`)).data;
  const by = Object.fromEntries(j.lines.map((l) => [l.account_code, l.debit_cents - l.credit_cents]));
  assert.deepEqual(by, { 1000: 1100, 1010: 1100, 4000: -2000, 2200: -200, 5000: 800, 1400: -800 }, JSON.stringify(j.lines));
  assert.equal(j.debit_cents, j.credit_cents);
  assert.deepEqual([j.sales, j.refunds], [2, 1]);

  // Mapping: rename the sales account. Posting needs a connection.
  const save = await api('/accounting', 'PUT', { accounts: { revenue: { code: '200', name: 'Sales - shop' }, tax: { code: '820', name: 'VAT' } },
    category_accounts: { [cat.id]: { code: '210', name: 'Gadget sales' } } });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  assert.equal((await api('/accounting', 'PUT', { accounts: { revenue: { code: 'bad code!', name: 'x' } } })).status, 400);
  assert.equal((await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).status, 400, 'connect first');
  const conn = await api('/accounting/connect', 'POST', { provider: 'xero' });
  assert.equal(conn.status, 200);
  const org = conn.data.external_org;

  let days = (await api(`/accounting/days?from=${yesterday}&to=${yesterday}`)).data;
  assert.deepEqual(days.map((d) => d.status), ['unposted']);

  // A provider outage: the posting fails, and is retried later under the same reference.
  ledger.failNext = 1;
  let r = (await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).data.results;
  assert.equal(r[0].status, 'failed');
  assert.match(r[0].error, /unavailable/);
  assert.equal(ledger.count('xero', org), 0);
  r = (await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).data.results;
  assert.equal(r[0].status, 'posted', JSON.stringify(r));
  const ref = r[0].reference;
  assert.match(ref, new RegExp(`^TC-${yesterday.replace(/-/g, '')}-[0-9a-f]{6}$`));
  const booked = ledger.books.get(`xero:${org}:${ref}`);
  assert.deepEqual(booked.lines.find((l) => l.account_code === '200'), { account_code: '200', account_name: 'Sales - shop',
    description: `Sales, ${'Main store'}`, debit_cents: 0, credit_cents: 2000 }, JSON.stringify(booked.lines));

  // Posting again does nothing; a lost acknowledgement is retried and the ledger refuses the duplicate.
  assert.equal((await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).data.results.length, 0);
  await withTenant(I.id, (c) => c.query("UPDATE journal_postings SET status = 'failed', error = 'Timed out' WHERE reference = $1", [ref]));
  r = (await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).data.results;
  assert.deepEqual([r[0].status, r[0].duplicate, ledger.count('xero', org)], ['posted', true, 1]);

  // An offline sale for yesterday syncs late: the day shows as changed, and only the difference is posted.
  const late = await sell(1, 'cash');
  await toYesterday();
  days = (await api(`/accounting/days?from=${yesterday}&to=${yesterday}`)).data;
  assert.equal(days[0].status, 'changed');
  r = (await api('/accounting/post', 'POST', { from: yesterday, to: yesterday })).data.results;
  assert.equal(r[0].reference, `${ref}-C1`);
  assert.equal(r[0].total_cents, 1100 + 400);
  const corr = ledger.books.get(`xero:${org}:${ref}-C1`).lines;
  assert.deepEqual(Object.fromEntries(corr.map((l) => [l.account_code, l.debit_cents - l.credit_cents])),
    { 1000: 1100, 200: -1000, 820: -100, 5000: 400, 1400: -400 });
  assert.ok(late.id);
  assert.equal((await api(`/accounting/days?from=${yesterday}&to=${yesterday}`)).data[0].status, 'posted');
  assert.equal(ledger.count('xero', org), 2);

  // The automatic job posts nothing more, because nothing changed.
  await api('/accounting', 'PUT', { auto_post: true, posting_hour: 0 });
  await autoPost();
  assert.equal(ledger.count('xero', org), 2);

  // CSV export balances, and only managers of settings can use any of this.
  const csv = await (await fetch(`${base}/api/accounting/export?from=${yesterday}&to=${yesterday}`, { headers: { Authorization: `Bearer ${I.token}` } })).text();
  const rows = csv.trim().split('\n').slice(1).map((l) => l.split(','));
  // Debit and credit are the last two columns (descriptions may contain quoted commas).
  const sum = (i) => rows.reduce((t, x) => t + Number(x.at(i) || 0), 0);
  assert.equal(sum(-2).toFixed(2), sum(-1).toFixed(2));
  assert.equal(sum(-2).toFixed(2), '45.00');
  assert.equal(difference(booked.lines, booked.lines).length, 0);
  assert.equal((await api('/staff', 'POST', { email: `cashier-i-${run}@example.test`, full_name: 'Ivy Cashier', role: 'cashier', pin: '9191' })).status, 201);
  assert.equal((await call('/accounting', { token: (await pinSwitch(I, '9191')).data.token })).status, 403);
  assert.equal((await call(`/accounting/journal?store_id=${I.store}&date=${yesterday}`, { token: A.token })).status, 404);
});

// ---------------------------------------------------------------- US-1004 e-commerce sync

test('online store: two-way product sync, POS wins conflicts and stock, signed idempotent order webhook', async () => {
  const J = { slug: `test-j-${run}`, email: `owner-j-${run}@example.test` };
  await signup(J);
  const api = (path, method = 'GET', body, token = J.token) => call(path, { token, method, body });
  const tea = (await api('/products', 'POST', { name: 'Tea', sku: 'T-1', price: '3', cost: '1', opening_stock: 20 })).data.id;
  const domain = `test-j-${run}.myshopify.com`;
  const onlineBySku = (sku) => shop.list(domain).find((p) => p.sku === sku);
  const posQty = async (id) => (await api(`/inventory?store_id=${J.store}`)).data.rows.find((r) => r.id === id)?.qty;

  assert.equal((await api('/ecommerce/connect', 'POST', { shop_domain: 'not a shop', store_id: J.store })).status, 400);
  const conn = await api('/ecommerce/connect', 'POST', { shop_domain: domain, store_id: J.store });
  assert.equal(conn.status, 201, JSON.stringify(conn.data));
  assert.equal(conn.data.first_sync.listed, 2);
  assert.deepEqual([onlineBySku('W-1').inventory, onlineBySku('T-1').price_cents], [100, 300]);
  assert.equal((await api('/ecommerce/connect', 'POST', { shop_domain: domain, store_id: J.store })).status, 409);

  // Created online: imported with its stock. Edited online only: copied to the POS.
  assert.equal((await api('/ecommerce/simulator/products', 'PUT', { sku: 'ONL-1', title: 'Gift box', price_cents: 1500, inventory: 7 })).status, 201);
  await api('/ecommerce/simulator/products', 'PUT', { id: onlineBySku('W-1').id, price_cents: 1200 });
  let r = (await api('/ecommerce/sync', 'POST')).data;
  assert.deepEqual([r.imported, r.pulled, r.conflicts], [1, 1, 0], JSON.stringify(r));
  const products = (await api('/products')).data;
  const box = products.find((p) => p.sku === 'ONL-1');
  assert.equal(box.name, 'Gift box');
  assert.equal(await posQty(box.id), 7);
  assert.equal(products.find((p) => p.sku === 'W-1').price_cents, 1200);

  // Changed in both places: the POS wins, and the conflict is logged.
  assert.equal((await api(`/products/${tea}`, 'PUT', { name: 'Tea', sku: 'T-1', price: '4', cost: '1' })).status, 200);
  await api('/ecommerce/simulator/products', 'PUT', { id: onlineBySku('T-1').id, price_cents: 350, title: 'Green tea' });
  r = (await api('/ecommerce/sync', 'POST')).data;
  assert.equal(r.conflicts, 1);
  assert.deepEqual([onlineBySku('T-1').price_cents, onlineBySku('T-1').title], [400, 'Tea']);

  // Stock edited online is overwritten by the POS quantity.
  await api('/ecommerce/simulator/products', 'PUT', { id: onlineBySku('W-1').id, inventory: 999 });
  r = (await api('/ecommerce/sync', 'POST')).data;
  assert.equal(r.stock_overwritten, 1);
  assert.equal(onlineBySku('W-1').inventory, 100);

  // An order online, through the public webhook: verified, applied once, then stock pushed back.
  const order = shop.order(domain, [{ sku: 'W-1', qty: 3 }, { sku: 'NOPE', qty: 1, title: 'Unknown thing', price_cents: 100 }]);
  const raw = JSON.stringify(order);
  const hook = (sig) => fetch(`${base}/api/ecommerce-webhooks/${domain}/orders`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-Sha256': sig }, body: raw });
  assert.equal((await hook('bad')).status, 401);
  const ok = await hook(signWebhook(conn.data.webhook_secret, raw));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { received: true, duplicate: false });
  assert.equal(await posQty(J.product), 97);
  assert.equal(onlineBySku('W-1').inventory, 97);
  const again = await hook(signWebhook(conn.data.webhook_secret, raw));
  assert.equal((await again.json()).duplicate, true);
  assert.equal(await posQty(J.product), 97, 'an order is taken off stock once');
  const moves = (await api(`/inventory/movements?product_id=${J.product}`)).data;
  assert.equal(moves[0].reason, 'online_order');

  // A sale at the till: the next sync sends the new quantity online.
  assert.equal((await api('/shifts/open', 'POST', { register_id: J.register, opening_float_cents: 0 })).status, 201);
  assert.equal((await api('/sales', 'POST', { register_id: J.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: J.product, qty: 2 }], payments: [{ method: 'cash', amount_cents: 5000 }] })).status, 201);
  await api('/ecommerce/sync', 'POST');
  assert.equal(onlineBySku('W-1').inventory, 95);

  const status = (await api('/ecommerce')).data;
  assert.equal(status.linked, 3);
  assert.equal(status.orders[0].unmatched.length, 1);
  assert.ok(status.log.some((l) => l.kind === 'conflict'));
  assert.equal((await api('/staff', 'POST', { email: `cashier-j-${run}@example.test`, full_name: 'Jo Cashier', role: 'cashier', pin: '9292' })).status, 201);
  assert.equal((await call('/ecommerce', { token: (await pinSwitch(J, '9292')).data.token })).status, 403);
  assert.equal((await call('/ecommerce', { token: A.token })).data.connection, null, 'other businesses see nothing');
});

// ---------------------------------------------------------------- US-107 custom domains

test('custom domains: DNS TXT verification, automatic TLS with renewal, branded sign-in, plan gated', async () => {
  const K = { slug: `test-k-${run}`, email: `owner-k-${run}@example.test` };
  await signup(K);
  const api = (path, method = 'GET', body, token = K.token) => call(path, { token, method, body });
  assert.equal((await api('/domains')).status, 403, 'not on the starter plan');
  await adminPool.query("UPDATE tenants SET plan_code = 'growth' WHERE id = $1", [K.id]);
  invalidateFlags();
  assert.ok((await api('/auth/me')).data.features.custom_domains);

  for (const bad of ['', 'not a domain', 'shop.tillcloud.app', 'localhost']) {
    assert.equal((await api('/domains', 'POST', { domain: bad })).status, 400, bad);
  }
  const domain = `pos.k-${run}.example`;
  const add = await api('/domains', 'POST', { domain: `https://POS.K-${run}.example/` });
  assert.equal(add.status, 201, JSON.stringify(add.data));
  assert.equal(add.data.domain, domain);
  const [txt, cname] = add.data.records;
  assert.deepEqual([txt.type, txt.name, cname.value], ['TXT', `_tillcloud-challenge.${domain}`, 'custom.tillcloud.app']);
  assert.equal((await api('/domains', 'POST', { domain })).status, 409, 'one business per domain');

  // DNS as the business sets it up, step by step.
  const dnsRecords = { txt: {}, cname: {} };
  const lookup = (kind) => async (name) => {
    if (!dnsRecords[kind][name]) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    return dnsRecords[kind][name];
  };
  const realTxt = resolver.txt;
  const realCname = resolver.cname;
  resolver.txt = lookup('txt');
  resolver.cname = lookup('cname');
  try {
    let v = (await api(`/domains/${add.data.id}/verify`, 'POST')).data;
    assert.deepEqual([v.status, v.live], ['pending', false]);
    assert.match(v.check_error, /No TXT record found/);
    dnsRecords.txt[txt.name] = [['tillcloud-verify=wrong']];
    v = (await api(`/domains/${add.data.id}/verify`, 'POST')).data;
    assert.match(v.check_error, /does not contain/);

    // Right record: verified, certificate issued straight away; the CNAME is still missing.
    dnsRecords.txt[txt.name] = [['some-other-record'], [txt.value]];
    v = (await api(`/domains/${add.data.id}/verify`, 'POST')).data;
    assert.deepEqual([v.status, v.cert_status, v.live, v.cname_ok], ['verified', 'issued', true, false]);
    assert.match(v.check_error, /CNAME/);
    assert.ok(acme.issued.includes(domain));
    const days = (Date.parse(v.cert_expires_at) - Date.now()) / 86_400_000;
    assert.ok(days > 89 && days <= 90);

    // Sign-in on the custom domain is branded for this business.
    const brandingFor = (host) => new Promise((resolve, reject) => {
      const u = new URL(`${base}/api/public/branding`);
      http.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { Host: host } }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });
    clearHostCache();
    assert.deepEqual(await brandingFor(domain), { business: `Test ${K.slug}`, slug: K.slug });
    assert.deepEqual(await brandingFor('elsewhere.example'), { business: null });

    // Renewal 30 days before expiry: a failure keeps the current certificate, the next run renews.
    await adminPool.query("UPDATE custom_domains SET cert_expires_at = now() + interval '10 days' WHERE id = $1", [add.data.id]);
    acme.failNext = 1;
    await runDomainJobs();
    let d = (await api('/domains')).data[0];
    assert.equal(d.cert_status, 'issued', 'still serving with the current certificate');
    assert.match(d.cert_error, /could not complete/);
    await runDomainJobs();
    d = (await api('/domains')).data[0];
    assert.ok(Date.parse(d.cert_expires_at) > Date.now() + 80 * 86_400_000, 'renewed');

    // A domain never verified gives up after 7 days.
    const stale = (await api('/domains', 'POST', { domain: `old.k-${run}.example` })).data;
    await adminPool.query("UPDATE custom_domains SET created_at = now() - interval '8 days' WHERE id = $1", [stale.id]);
    await runDomainJobs();
    assert.equal((await api('/domains')).data.find((x) => x.id === stale.id).status, 'failed');
    assert.equal((await api('/domains', 'POST', { domain: `third.k-${run}.example` })).status, 201);
    assert.equal((await api('/domains', 'POST', { domain: `fourth.k-${run}.example` })).status, 400, 'at most three');
    assert.equal((await api(`/domains/${stale.id}`, 'DELETE')).status, 204);
  } finally {
    resolver.txt = realTxt;
    resolver.cname = realCname;
  }
  assert.equal((await api('/staff', 'POST', { email: `cashier-k-${run}@example.test`, full_name: 'Kay Cashier', role: 'cashier', pin: '9393' })).status, 201);
  assert.equal((await call('/domains', { token: (await pinSwitch(K, '9393')).data.token })).status, 403);
});

// ---------------------------------------------------------------- US-1305 help centre

test('help centre: searchable from the app, context links per screen, articles managed by platform admins', async () => {
  const adminEmail = `padmin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Test Admin', true, now()) ON CONFLICT (email) DO NOTHING`, [adminEmail, await bcrypt.hash('admin-pass-1', 4)]);
  const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
  const help = (path, token = A.token, method = 'GET', body) => call(`/help${path}`, { token, method, body });

  assert.equal((await call('/help')).status, 401, 'signed-in users only');
  // Context: the articles for a screen.
  const inv = (await help('?context=stock-counts')).data.map((a) => a.slug);
  assert.deepEqual(inv, ['stock-counts']);
  // Search by word start, with the current screen's articles first.
  const found = (await help('?q=refu')).data;
  assert.equal(found[0].slug, 'refunds');
  assert.match(found[0].snippet, /\*\*Refund/i);
  const stock = (await help(`?q=${encodeURIComponent('stock')}&context=stock-transfers`)).data;
  assert.equal(stock[0].slug, 'stock-transfers');
  assert.ok(stock.length > 3);
  assert.deepEqual((await help('?q=zzzzqqq')).data, []);
  // Platform admins can read help too.
  assert.equal((await help('?q=vat', admin)).status, 200);

  const art = (await help('/stock-counts')).data;
  assert.match(art.body, /## Starting a count/);
  assert.ok(art.related.some((r) => r.slug === 'stock-adjustments'));
  assert.equal((await help('/stock-counts/feedback', A.token, 'POST', { helpful: true })).status, 204);
  assert.equal((await help('/stock-counts/feedback', A.token, 'POST', {})).status, 400);

  // Managing articles: platform only; drafts stay hidden; the app role cannot write them.
  const slug = `test-${run}`;
  const p = (path, method = 'GET', body) => call(`/platform/help${path}`, { token: admin, method, body });
  assert.notEqual((await call('/platform/help', { token: A.token })).status, 200);
  assert.equal((await p('', 'POST', { slug, title: 'Gift cards explained', summary: 'Selling and redeeming', body: 'Sell a **gift card** at the till.',
    contexts: ['pos', 'not-a-screen'], published: false })).status, 201);
  assert.equal((await p('', 'POST', { slug, title: 'x', body: 'y' })).status, 409);
  assert.equal((await p('', 'POST', { slug: 'Bad Slug!', title: 'x', body: 'y' })).status, 400);
  assert.equal((await help(`/${slug}`)).status, 404, 'a draft is not visible');
  assert.deepEqual((await help('?q=gift')).data.map((a) => a.slug), []);
  assert.equal((await p(`/${slug}`, 'PUT', { title: 'Gift cards explained', summary: 'Selling and redeeming', body: 'Sell a **gift card** at the till.',
    contexts: ['pos'], published: true })).status, 200);
  assert.deepEqual((await help('?q=gift')).data.map((a) => a.slug), [slug]);
  assert.ok((await help('?context=pos')).data.some((a) => a.slug === slug));
  await help(`/${slug}`);
  const listed = (await p('')).data.articles.find((a) => a.slug === slug);
  assert.deepEqual([listed.views, listed.contexts, listed.updated_by], [1, ['pos'], 'Test Admin']);
  const ours = (await p('')).data.articles.find((a) => a.slug === 'stock-counts');
  assert.ok(ours.helpful_yes >= 1);
  await assert.rejects(appPool.query("UPDATE help_articles SET title = 'x'"), /permission denied/);
  assert.equal((await p(`/${slug}`, 'DELETE')).status, 204);
  assert.equal((await help(`/${slug}`)).status, 404);
});

// ---------------------------------------------------------------- US-1401 head office

test('head office: every store today against last week; staff limited to their stores by the database', async () => {
  const L = { slug: `test-l-${run}`, email: `owner-l-${run}@example.test` };
  await signup(L);
  await adminPool.query("UPDATE tenants SET plan_code = 'growth' WHERE id = $1", [L.id]);
  const api = (path, method = 'GET', body, token = L.token) => call(path, { token, method, body });
  const west = (await api('/stores', 'POST', { name: 'West' })).data.id;
  const reg = await api('/registers', 'POST', { store_id: west, name: 'West till' });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  const westRegister = reg.data.id;
  await api('/inventory/adjustments', 'POST', { store_id: L.store, product_id: L.product, reason: 'received', qty: 50 });
  await api('/inventory/adjustments', 'POST', { store_id: west, product_id: L.product, reason: 'received', qty: 50 });
  const sell = async (register, qty, token = L.token) => {
    assert.ok([201, 409].includes((await api('/shifts/open', 'POST', { register_id: register, opening_float_cents: 0 }, token)).status));
    const r = await api('/sales', 'POST', { register_id: register, idempotency_key: crypto.randomUUID(),
      lines: [{ product_id: L.product, qty }], payments: [{ method: 'cash', amount_cents: qty * 1100 }] }, token);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  await sell(L.register, 2);
  await sell(westRegister, 1);
  // Last week's same weekday, earlier in the day: the main store sold 1.
  const old = await sell(L.register, 1);
  await adminPool.query("UPDATE sales SET sold_at = now() - interval '7 days' - interval '1 minute' WHERE id = $1", [old]);

  const all = (await api('/head-office')).data;
  assert.equal(all.limited, false);
  assert.equal(all.stores.length, 2);
  const main = all.stores.find((s) => s.store_id === L.store);
  assert.equal(main.net_cents, 2200);
  assert.equal(main.last_week_cents, 1100);
  assert.equal(main.change_pct, 100);
  assert.equal(all.total.net_cents, 3300);
  assert.equal(all.total.transactions, 2);
  assert.equal(all.hourly.length, 24);
  assert.equal(all.hourly.reduce((t, h) => t + h.today_cents, 0), 3300);
  assert.equal(all.top_products[0].qty, 3);
  const one = (await api(`/head-office?store_id=${west}`)).data;
  assert.equal(one.summary.net_cents, 1100);
  assert.equal(one.hourly.reduce((t, h) => t + h.today_cents, 0), 1100);

  // A manager for West only.
  assert.equal((await api('/staff', 'POST', { full_name: 'Wes Manager', email: `mgr0-l-${run}@example.test`, role: 'manager', store_ids: 'x' })).status, 400);
  const added = await api('/staff', 'POST', { full_name: 'Wes Manager', email: `mgr-l-${run}@example.test`, role: 'manager', store_ids: [west] });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.deepEqual(added.data.store_ids, [west]);
  const mgr = (await call('/auth/login', { method: 'POST', body: { email: `mgr-l-${run}@example.test`, password: await acceptInvite(added.data.email) } })).data.token;
  const me = (await api('/auth/me', 'GET', undefined, mgr)).data;
  assert.deepEqual(me.stores.map((s) => s.id), [west]);
  assert.deepEqual(me.user.store_ids, [west]);

  const ho = (await api('/head-office', 'GET', undefined, mgr)).data;
  assert.equal(ho.limited, true);
  assert.deepEqual(ho.stores.map((s) => s.store_id), [west]);
  assert.equal(ho.total.net_cents, 1100);
  assert.equal((await api(`/head-office?store_id=${L.store}`, 'GET', undefined, mgr)).status, 404);
  // Lists and reports leave out the other store, without any code of their own.
  const sales = (await api('/sales', 'GET', undefined, mgr)).data;
  assert.equal(sales.length, 1);
  assert.equal(sales[0].store_name, 'West');
  assert.equal((await api('/sales', 'GET')).data.length, 3, 'the owner sees every store');
  const inv = (await api(`/inventory?store_id=${L.store}`, 'GET', undefined, mgr)).data;
  assert.equal(inv.rows.find((r) => r.id === L.product).qty, 0, 'no stock figures of the main store');
  assert.equal((await api(`/inventory?store_id=${west}`, 'GET', undefined, mgr)).data.rows.find((r) => r.id === L.product).qty, 49);
  // Writes to the other store are refused.
  const adj = await api('/inventory/adjustments', 'POST', { store_id: L.store, product_id: L.product, reason: 'received', qty: 5 }, mgr);
  assert.ok([403, 404].includes(adj.status), `${adj.status} ${JSON.stringify(adj.data)}`);
  const shift = await api('/shifts/open', 'POST', { register_id: L.register, opening_float_cents: 0 }, mgr);
  assert.ok([403, 404].includes(shift.status), `${shift.status}`);
  assert.equal((await withTenant(L.id, (c) => c.query('SELECT qty FROM stock_levels WHERE store_id = $1 AND product_id = $2', [L.store, L.product]))).rows[0].qty, 147,
    '100 opening + 50 received − 3 sold; untouched by the manager');
  // The database itself: a transaction scoped to West cannot see or write the main store's rows.
  await withTenant(L.id, async (c) => {
    assert.equal((await c.query('SELECT count(*)::int AS n FROM sales WHERE store_id = $1', [L.store])).rows[0].n, 0);
    assert.equal((await c.query('SELECT count(*)::int AS n FROM registers')).rows[0].n, 1);
    assert.equal((await c.query('UPDATE stock_levels SET qty = 0 WHERE store_id = $1', [L.store])).rowCount, 0);
  }, { storeIds: [west] });

  // Granting: a limited manager cannot give access beyond their own stores or to all stores.
  assert.equal((await api('/staff', 'POST', { full_name: 'Al Cashier', email: `c1-l-${run}@example.test`, role: 'cashier', store_ids: null }, mgr)).status, 403);
  assert.equal((await api('/staff', 'POST', { full_name: 'Al Cashier', email: `c1-l-${run}@example.test`, role: 'cashier', store_ids: [L.store] }, mgr)).status, 403);
  const cashier = await api('/staff', 'POST', { full_name: 'Al Cashier', email: `c2-l-${run}@example.test`, role: 'cashier', pin: '9494' }, mgr);
  assert.equal(cashier.status, 201, JSON.stringify(cashier.data));
  assert.deepEqual(cashier.data.store_ids, [west], 'staff added by a limited manager work at their stores');
  const ownerId = (await api('/staff')).data.find((s) => s.role === 'owner').id;
  assert.equal((await api(`/staff/${ownerId}`, 'PUT', { store_ids: [west] })).status, 400, 'owners always see every store');
  // The owner widens the manager to all stores; the next request sees both.
  assert.equal((await api(`/staff/${added.data.id}`, 'PUT', { store_ids: null })).status, 200);
  assert.equal((await api('/head-office', 'GET', undefined, mgr)).data.stores.length, 2);
  assert.equal((await api('/staff')).data.find((s) => s.id === added.data.id).store_ids, null);
});

// ---------------------------------------------------------------- US-1402 franchise catalog

test('store prices: customer list, then store price, then store list, then central; limits are inclusive', () => {
  const p = { price_cents: 1000, store_price_cents: 1150, list_prices: { c: 800, s: 900 } };
  assert.deepEqual(resolvePrice(p, { customerListId: 'c', storeListId: 's' }), { cents: 800, listId: 'c' });
  assert.equal(resolvePrice(p, { storeListId: 's' }).cents, 1150);
  assert.equal(resolvePrice({ ...p, store_price_cents: null }, { storeListId: 's' }).cents, 900);
  assert.equal(resolvePrice({ price_cents: 1000 }).cents, 1000);
  assert.equal(withinLimit(1200, 1000, 20), true);
  assert.equal(withinLimit(1201, 1000, 20), false);
  assert.equal(withinLimit(800, 1000, 20), true);
  assert.equal(withinLimit(5000, 1000, null), true);
});

test('franchise catalog: central catalog, store overrides within head office rules, visible and audited', async () => {
  const M = { slug: `test-m-${run}`, email: `owner-m-${run}@example.test` };
  await signup(M);
  await adminPool.query("UPDATE tenants SET plan_code = 'growth' WHERE id = $1", [M.id]);
  const api = (path, method = 'GET', body, token = M.token) => call(path, { token, method, body });
  const uptown = (await api('/stores', 'POST', { name: 'Uptown' })).data.id;
  const reg = await api('/registers', 'POST', { store_id: uptown, name: 'Uptown till' });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  const gadget = await api('/products', 'POST', { name: 'Gadget', sku: 'G-1', price: '20.00', track_stock: false });
  assert.equal(gadget.status, 201, JSON.stringify(gadget.data));
  const G = gadget.data.id;
  await api('/inventory/adjustments', 'POST', { store_id: uptown, product_id: M.product, reason: 'received', qty: 20 });

  assert.deepEqual((await api('/store-catalog/rules')).data, { mode: 'price_and_menu', max_pct: null });
  assert.equal((await api('/store-catalog/rules', 'PUT', { mode: 'any' })).status, 400);
  assert.deepEqual((await api('/store-catalog/rules', 'PUT', { mode: 'price_and_menu', max_pct: 20 })).data, { mode: 'price_and_menu', max_pct: 20 });

  // A franchisee manager for Uptown only.
  const added = await api('/staff', 'POST', { full_name: 'Uma Manager', email: `mgr-m-${run}@example.test`, role: 'manager', store_ids: [uptown] });
  assert.equal(added.status, 201);
  const mgr = (await call('/auth/login', { method: 'POST', body: { email: `mgr-m-${run}@example.test`, password: await acceptInvite(added.data.email) } })).data.token;
  const as = (path, method = 'GET', body) => api(path, method, body, mgr);

  // The central catalog is head office's.
  assert.equal((await as(`/products/${M.product}`, 'PUT', { name: 'Widget', sku: 'W-1', price: '5.00' })).status, 403);
  assert.equal((await as('/products', 'POST', { name: 'Local thing', sku: 'L-1', price: '1.00' })).status, 403);
  assert.equal((await as('/store-catalog/rules', 'PUT', { mode: 'off' })).status, 403);

  // Overrides within the rules, with a reason.
  assert.equal((await as(`/store-catalog/${uptown}/${M.product}`, 'PUT', { price_cents: 1300, reason: 'Rent' })).status, 400, 'more than 20% above');
  assert.equal((await as(`/store-catalog/${uptown}/${M.product}`, 'PUT', { price_cents: 1150 })).status, 400, 'a reason is required');
  const set = await as(`/store-catalog/${uptown}/${M.product}`, 'PUT', { price_cents: 1150, reason: 'Higher rent uptown' });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.price_cents, 1150);
  assert.equal((await as(`/store-catalog/${uptown}/${G}`, 'PUT', { available: false, reason: 'Not stocked here' })).status, 200);
  assert.equal((await as(`/store-catalog/${M.store}/${M.product}`, 'PUT', { price_cents: 1100, reason: 'x' })).status, 403, 'not their store');

  // The till at Uptown sells at the store price and without the gadget; the main store is unchanged.
  const tillUp = (await api(`/products?store_id=${uptown}&till=1`)).data;
  assert.equal(tillUp.find((p) => p.id === M.product).store_price_cents, 1150);
  assert.equal(tillUp.some((p) => p.id === G), false);
  assert.equal((await api(`/products?store_id=${uptown}`)).data.find((p) => p.id === G).available_here, false);
  const tillMain = (await api(`/products?store_id=${M.store}&till=1`)).data;
  assert.equal(tillMain.find((p) => p.id === M.product).store_price_cents, null);
  assert.equal(tillMain.some((p) => p.id === G), true);

  for (const r of [M.register, reg.data.id]) assert.equal((await api('/shifts/open', 'POST', { register_id: r, opening_float_cents: 0 })).status, 201);
  const sale = (register, product, extra = {}) => api('/sales', 'POST', { register_id: register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: product, qty: 1 }], payments: [{ method: 'cash', amount_cents: 5000 }], ...extra });
  const up = await sale(reg.data.id, M.product);
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal(up.data.lines[0].unit_price_cents, 1150);
  assert.equal((await sale(M.register, M.product)).data.lines[0].unit_price_cents, 1000);
  assert.equal((await sale(reg.data.id, G)).status, 400, 'off the menu here');
  assert.equal((await sale(reg.data.id, G, { offline: true })).status, 201, 'an offline sale made before the change still counts');
  assert.equal((await sale(M.register, G)).status, 201);
  // A store price list does not undercut the store's own price.
  const list = (await api('/price-lists', 'POST', { name: 'Uptown list' })).data;
  await api(`/price-lists/${list.id}/items`, 'PUT', { items: [{ product_id: M.product, price: '9.00' }] });
  await adminPool.query('UPDATE stores SET price_list_id = $1 WHERE id = $2', [list.id, uptown]);
  assert.equal((await sale(reg.data.id, M.product)).data.lines[0].unit_price_cents, 1150);

  // Head office tightens the rules: prices only. Taking more items off is refused; putting one back is allowed.
  await api('/store-catalog/rules', 'PUT', { mode: 'price', max_pct: 20 });
  assert.equal((await as(`/store-catalog/${uptown}/${M.product}`, 'PUT', { available: false, reason: 'x' })).status, 403);
  assert.equal((await as(`/store-catalog/${uptown}/${G}`, 'PUT', { available: true, reason: 'Back in stock' })).data.cleared, true);

  // The central price moves: the store price is now more than 20% below and is flagged.
  assert.equal((await api(`/products/${M.product}`, 'PUT', { name: 'Widget', sku: 'W-1', price: '15.00' })).status, 200);
  const view = (await as(`/store-catalog?store_id=${uptown}`)).data;
  const w = view.rows.find((r) => r.id === M.product);
  assert.equal(w.central_price_cents, 1500);
  assert.equal(w.store_price_cents, 1150);
  assert.equal(w.diff_pct, -23.3);
  assert.equal(w.out_of_range, true);
  assert.equal(view.summary.out_of_range, 1);
  assert.equal((await as(`/store-catalog?store_id=${M.store}`)).status, 403);

  // Visible: head office sees every store's overrides; the franchisee only theirs.
  await api(`/store-catalog/${M.store}/${G}`, 'PUT', { price_cents: 2100, reason: 'Flagship' });
  assert.equal((await api('/store-catalog/overview')).data.rows.length, 2);
  assert.deepEqual((await as('/store-catalog/overview')).data.rows.map((r) => r.store_name), ['Uptown']);

  // Auditable: the history keeps every change with who, why and the central price then.
  const hist = (await api(`/store-catalog/history?product_id=${M.product}`)).data;
  assert.equal(hist.length, 1);
  assert.equal(hist[0].actor_name, 'Uma Manager');
  assert.equal(hist[0].reason, 'Higher rent uptown');
  assert.equal(hist[0].central_price_cents, 1000);
  assert.equal(hist[0].new_price_cents, 1150);
  const gh = (await api(`/store-catalog/history?product_id=${G}`)).data;
  assert.deepEqual(gh.map((e) => e.action), ['set', 'cleared', 'set']);
  assert.deepEqual(gh.map((e) => e.store_id), [M.store, uptown, uptown]);
  assert.equal(gh[2].new_available, false);
  const audit = (await api('/audit?action=catalog.override_set')).data;
  assert.ok(JSON.stringify(audit).includes('catalog.override_set'));
  await withTenant(M.id, async (c) => {
    await assert.rejects(c.query('UPDATE store_override_events SET reason = $1', ['edited']), /permission denied/);
  });

  // Off: stores sell the central catalog; reset clears what is left and keeps the history.
  await api('/store-catalog/rules', 'PUT', { mode: 'off', max_pct: null });
  assert.equal((await as(`/store-catalog/${uptown}/${M.product}`, 'PUT', { price_cents: 1400, reason: 'x' })).status, 403);
  assert.equal((await as(`/store-catalog/${uptown}/reset`, 'POST', {})).data.reset, 1);
  assert.equal((await api(`/products?store_id=${uptown}&till=1`)).data.find((p) => p.id === M.product).store_price_cents, null);
  assert.equal((await api(`/store-catalog/history?store_id=${uptown}&product_id=${M.product}`)).data[0].action, 'reset');
});

// ---------------------------------------------------------------- US-1403 single sign-on

test('SSO role mapping: first matching group, custom roles, default role or refusal', () => {
  const conn = { role_mappings: [{ group: 'pos-managers', role: 'manager' }, { group: 'tills', role_id: 'r1' }], default_role: null };
  assert.deepEqual(roleFor(conn, ['staff', 'tills', 'pos-managers']), { role: 'manager', role_id: null });
  assert.deepEqual(roleFor(conn, 'tills'), { role: 'custom', role_id: 'r1' });
  assert.equal(roleFor(conn, ['nobody']), null);
  assert.deepEqual(roleFor({ ...conn, default_role: 'readonly' }, undefined), { role: 'readonly', role_id: null });
});

test('SSO: OpenID Connect sign-in with signed ID tokens, JIT provisioning, roles from groups, enforcement', async () => {
  const N = { slug: `test-n-${run}`, email: `owner-n-${run}@example.test` };
  await signup(N);
  const api = (path, method = 'GET', body, token = N.token) => call(path, { token, method, body });
  const domain = `n${run}.example.com`;
  process.env.SSO_ALLOW_LOCAL_HTTP = '1';

  // A small OpenID Connect provider.
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map();
  let issuer;
  const idp = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (url.pathname === '/token') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const p = new URLSearchParams(raw);
      const grant = codes.get(p.get('code'));
      codes.delete(p.get('code'));
      if (!grant || p.get('client_secret') !== 'shh' || p.get('client_id') !== 'tillcloud') return json(400, { error: 'invalid_grant' });
      const challenge = crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url');
      if (challenge !== grant.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE check failed' });
      const id_token = jwt.sign({ nonce: grant.nonce, ...grant.claims }, grant.key || privateKey,
        { algorithm: 'RS256', keyid: 'k1', issuer: grant.iss || issuer, audience: 'tillcloud', expiresIn: grant.exp || '5m' });
      return json(200, { access_token: 'at', token_type: 'Bearer', id_token });
    }
    json(404, { error: 'not found' });
  });
  await new Promise((r) => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${idp.address().port}`;
  idp.unref(); // a failing assertion must not keep the test run alive

  /** Signs in through the provider as someone; returns { status, token, error }. */
  const ssoSignIn = async (claims, extra = {}) => {
    const start = await call('/sso/start', { method: 'POST', body: { email: claims.email } });
    if (start.status !== 200) return { status: start.status, error: start.data.error };
    const u = new URL(start.data.url);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    const code = crypto.randomUUID();
    codes.set(code, { claims, nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), ...extra });
    const cb = await fetch(`${base}/api/sso/callback?code=${code}&state=${u.searchParams.get('state')}`, { redirect: 'manual' });
    const loc = decodeURIComponent(cb.headers.get('location'));
    if (loc.startsWith('/#/sso/error/')) return { status: 'refused', error: loc.slice(13) };
    const ex = await call('/sso/exchange', { method: 'POST', body: { code: loc.slice(7) } });
    assert.equal((await call('/sso/exchange', { method: 'POST', body: { code: loc.slice(7) } })).status, 401, 'the code works once');
    return { status: ex.status, token: ex.data.token };
  };

  // Enterprise only.
  assert.equal((await api('/sso/connection')).status, 403);
  await adminPool.query("UPDATE tenants SET plan_code = 'enterprise' WHERE id = $1", [N.id]);
  invalidateFlags();
  const roles = (await api('/roles', 'POST', { name: 'Shift lead', permissions: ['pos.sell', 'sales.view', 'shift.operate', 'approve'] }));
  assert.equal(roles.status, 201, JSON.stringify(roles.data));
  const disc = (await api('/sso/discover', 'POST', { issuer })).data;
  assert.equal(disc.jwks_uri, `${issuer}/jwks`);
  const conn = { ...disc, client_id: 'tillcloud', client_secret: 'shh', email_domains: `${domain}, @${domain}`,
    role_mappings: [{ group: 'pos-managers', role: 'manager' }, { group: 'pos-leads', role_id: roles.data.id }, { group: 'pos-tills', role: 'cashier' }],
    enabled: true };
  assert.equal((await api('/sso/connection', 'PUT', { ...conn, email_domains: 'gmail.com' })).status, 400);
  assert.equal((await api('/sso/connection', 'PUT', { ...conn, role_mappings: [{ group: 'x', role: 'owner' }] })).status, 400, 'never owners');
  assert.equal((await api('/sso/connection', 'PUT', { ...conn, issuer: 'http://idp.example.com' })).status, 400, 'https only');
  const saved = await api('/sso/connection', 'PUT', conn);
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(saved.data.email_domains, [domain]);
  assert.equal(saved.data.has_secret, true);
  assert.equal(JSON.stringify(saved.data).includes('shh'), false, 'the secret is never sent back');

  // JIT: a new manager from the pos-managers group.
  const ana = { sub: 'idp-ana', email: `ana@${domain}`, email_verified: true, name: 'Ana Admin', groups: ['staff', 'pos-managers'] };
  const first = await ssoSignIn(ana);
  assert.equal(first.status, 200, JSON.stringify(first));
  const me = (await call('/auth/me', { token: first.token })).data;
  assert.equal(me.user.role, 'manager');
  assert.equal(me.user.name, 'Ana Admin');
  assert.equal(me.tenant.slug, N.slug);
  assert.equal((await adminPool.query("SELECT method, mfa FROM sessions WHERE member_id = (SELECT id FROM memberships WHERE tenant_id = $1 AND sso_subject = 'idp-ana')", [N.id])).rows[0].method, 'sso');
  // Same person again: no duplicate; moved to the tills group, the role follows and old sessions end.
  const again = await ssoSignIn({ ...ana, groups: ['pos-tills'] });
  assert.equal((await call('/auth/me', { token: again.token })).data.user.role, 'cashier');
  assert.equal((await call('/auth/me', { token: first.token })).status, 401, 'sessions with the old role end');
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1', [ana.email])).rows[0].n, 1);
  // A custom role from a group.
  const lee = await ssoSignIn({ sub: 'idp-lee', email: `lee@${domain}`, name: 'Lee Lead', groups: ['pos-leads'] });
  assert.equal((await call('/auth/me', { token: lee.token })).data.user.role_id, roles.data.id);

  // Refusals.
  assert.match((await ssoSignIn({ sub: 'idp-zed', email: `zed@${domain}`, groups: ['finance'] })).error, /not in a group/);
  assert.match((await ssoSignIn({ sub: 'idp-ana', email: `ana@${domain}`, groups: ['pos-tills'] }, { key: other.privateKey })).error, /refused|signed/i, 'wrong key');
  assert.match((await ssoSignIn({ sub: 'idp-ana', email: `ana@${domain}`, groups: ['pos-tills'] }, { iss: 'https://evil.example' })).error, /refused/);
  assert.match((await ssoSignIn({ sub: 'idp-ana', email: `ana@${domain}`, groups: ['pos-tills'] }, { exp: -120 })).error, /expired/);
  assert.match((await ssoSignIn({ sub: 'someone-else', email: `ana@${domain}`, groups: ['pos-tills'] })).error, /different identity/);
  assert.match((await ssoSignIn({ sub: 'idp-uv', email: `uv@${domain}`, email_verified: false, groups: ['pos-tills'] })).error, /not verified/);
  assert.equal((await ssoSignIn({ sub: 'x', email: 'someone@elsewhere.example' })).status, 404);
  const replay = await fetch(`${base}/api/sso/callback?code=x&state=nope`, { redirect: 'manual' });
  assert.match(decodeURIComponent(replay.headers.get('location')), /expired or was already used/);
  // Deactivated in TillCloud: refused even though the provider says yes.
  const anaMember = (await api('/staff')).data.find((s) => s.email === ana.email);
  await api(`/staff/${anaMember.id}`, 'PUT', { active: false });
  assert.match((await ssoSignIn({ ...ana, groups: ['pos-tills'] })).error, /switched off/);
  await api(`/staff/${anaMember.id}`, 'PUT', { active: true });

  // Default role and JIT off.
  await api('/sso/connection', 'PUT', { ...conn, client_secret: undefined, default_role: 'readonly' });
  assert.equal((await call('/auth/me', { token: (await ssoSignIn({ sub: 'idp-zed', email: `zed@${domain}`, groups: [] })).token })).data.user.role, 'readonly');
  await api('/sso/connection', 'PUT', { ...conn, client_secret: undefined, jit_enabled: false });
  assert.match((await ssoSignIn({ sub: 'idp-new', email: `new@${domain}`, groups: ['pos-tills'] })).error, /do not have an account/);

  // Enforcement: staff on the domain cannot use a password; the owner can.
  const pw = await api('/staff', 'POST', { full_name: 'Pat Password', email: `pat@${domain}`, role: 'cashier' });
  const patLogin = async () => call('/auth/login', { method: 'POST', body: { email: `pat@${domain}`, password: await acceptInvite(pw.data.email) } });
  assert.equal((await patLogin()).status, 200);
  await api('/sso/connection', 'PUT', { ...conn, client_secret: undefined, enforce: true });
  const blocked = await patLogin();
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.sso_required, true);
  assert.equal((await call('/auth/login', { method: 'POST', body: { email: N.email, password: 'password123' } })).status, 200, 'owners keep their password');
  // Another business cannot claim the domain.
  assert.equal((await call('/sso/connection', { token: A.token, method: 'PUT', body: conn })).status, 403, 'not on enterprise');

  // Everything is in the audit log.
  const actions = (await adminPool.query('SELECT action FROM audit_log WHERE tenant_id = $1', [N.id])).rows.map((r) => r.action);
  for (const a of ['sso.created', 'sso.updated', 'sso.user_provisioned', 'sso.role_changed', 'sso.login']) assert.ok(actions.includes(a), a);
  // Switched off: SSO no longer starts and passwords work again.
  await api('/sso/connection', 'PUT', { ...conn, client_secret: undefined, enabled: false, enforce: true });
  assert.equal((await call('/sso/start', { method: 'POST', body: { email: ana.email } })).status, 404);
  assert.equal((await patLogin()).status, 200);
  idp.close();
  delete process.env.SSO_ALLOW_LOCAL_HTTP;
});

// ---------------------------------------------------------------- US-1404 data residency

test('data regions: pinned at creation, other regions sent elsewhere, backups only in the region', async () => {
  const pub = (await call('/public/regions')).data;
  assert.deepEqual(pub.regions.map((r) => r.code), ['af-south', 'eu-central', 'us-east']);
  assert.ok(pub.regions.every((r) => r.served_here));

  const O = { slug: `test-o-${run}`, email: `owner-o-${run}@example.test`, region: 'eu-central' };
  await signup(O);
  const me = (await call('/auth/me', { token: O.token })).data;
  assert.equal(me.tenant.region_code, 'eu-central');
  assert.equal(me.tenant.region_location, 'Frankfurt, Germany');
  const bad = await call('/auth/signup', { method: 'POST', body: { business_name: 'X', slug: `test-p-${run}`, email: `owner-p-${run}@example.test`,
    password: 'password123', region: 'mars-north' } });
  assert.equal(bad.status, 400);

  // A region this deployment does not serve: sent to its address, nothing stored here.
  process.env.SERVED_REGIONS = 'af-south,eu-central';
  try {
    const away = await call('/auth/signup', { method: 'POST', body: { business_name: 'US shop', slug: `test-p-${run}`, email: `owner-p-${run}@example.test`,
      password: 'password123', region: 'us-east' } });
    assert.equal(away.status, 421);
    assert.equal(away.data.app_url, 'https://us.tillcloud.app');
    assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM tenants WHERE slug = $1', [`test-p-${run}`])).rows[0].n, 0);
    assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [`owner-p-${run}@example.test`])).rows[0].n, 0);
  } finally {
    delete process.env.SERVED_REGIONS;
  }

  // Pinned: not even the platform's own connection can move it.
  await assert.rejects(adminPool.query("UPDATE tenants SET region_code = 'us-east' WHERE id = $1", [O.id]), /fixed when it is created/);
  await call('/tenant', { token: O.token, method: 'PUT', body: { name: 'Renamed', region_code: 'us-east' } });
  assert.equal((await adminPool.query('SELECT region_code FROM tenants WHERE id = $1', [O.id])).rows[0].region_code, 'eu-central');

  // Backups go to the region's own storage.
  const api = (path, method = 'GET', body) => call(path, { token: O.token, method, body });
  const b = await api('/data-region/backup', 'POST');
  assert.equal(b.status, 201, JSON.stringify(b.data));
  assert.equal(b.data.region_code, 'eu-central');
  assert.equal(b.data.location, 's3://tillcloud-backups-eu-central-1');
  assert.match(b.data.object_key, new RegExp(`^eu-central/${O.id}/`));
  const stored = backupStore.objects.get(`${b.data.location}/${b.data.object_key}`);
  assert.ok(stored, 'written to the EU bucket');
  assert.equal(crypto.createHash('sha256').update(stored).digest('hex'), b.data.sha256);
  const content = await readBackup(b.data.id);
  assert.equal(content.business[0].slug, O.slug);
  assert.equal(content.products.length, 1);
  assert.ok(![...backupStore.objects.keys()].some((k) => k.includes(O.id) && !k.startsWith('s3://tillcloud-backups-eu-central-1/')));
  // Storage in another region refuses the write.
  await assert.rejects(backupStore.put('eu-central', 's3://tillcloud-backups-us-east-1', 'x', Buffer.from('x')), /not backup storage in eu-central/);
  // A failed upload is recorded and reported.
  backupStore.failNext = 1;
  const failed = await api('/data-region/backup', 'POST');
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /did not accept/);
  const view = (await api('/data-region')).data;
  assert.equal(view.region.code, 'eu-central');
  assert.deepEqual(view.backups.map((x) => x.status), ['failed', 'completed']);

  // The daily job skips businesses backed up today and expires old backups.
  await adminPool.query("UPDATE tenant_backups SET expires_at = now() - interval '1 minute' WHERE id = $1", [b.data.id]);
  await adminPool.query("UPDATE tenant_backups SET created_at = now() - interval '2 days' WHERE tenant_id = $1", [O.id]);
  process.env.SERVED_REGIONS = 'eu-central';
  try {
    const r = await runBackups();
    assert.ok(r.expired >= 1);
    assert.equal(backupStore.objects.has(`${b.data.location}/${b.data.object_key}`), false, 'expired backups are deleted');
    assert.equal((await adminPool.query("SELECT count(*)::int AS n FROM tenant_backups WHERE tenant_id = $1 AND status = 'completed'", [O.id])).rows[0].n, 1);
    assert.equal((await adminPool.query("SELECT count(*)::int AS n FROM tenant_backups WHERE tenant_id = $1 AND status = 'completed' AND region_code <> 'eu-central'", [A.id])).rows[0].n, 0,
      'businesses in regions not served here are left to their own region');
    // A business in a region this deployment does not serve is never backed up from here.
    const off = await backupTenant(A.id);
    assert.equal(off.status, 'failed');
    assert.match(off.error, /does not serve af-south/);
  } finally {
    delete process.env.SERVED_REGIONS;
  }
  // Platform admins see each business's region.
  const adminEmail = `padmin-${run}@example.test`;
  const admin = (await call('/auth/login', { method: 'POST', body: { email: adminEmail, password: 'admin-pass-1' } })).data.token;
  if (admin) assert.equal((await call('/platform/tenants', { token: admin })).data.tenants.find((t) => t.slug === O.slug).region_code, 'eu-central');
});

// ---------------------------------------------------------------- US-502 card payments via gateway

test('card webhook signatures: timestamped HMAC, rejected when altered or stale', () => {
  const raw = '{"type":"payment_intent.succeeded"}';
  assert.equal(verifyCardWebhook(raw, signCardWebhook(raw)), true);
  assert.equal(verifyCardWebhook(raw.replace('succeeded', 'failed'), signCardWebhook(raw)), false);
  assert.equal(verifyCardWebhook(raw, signCardWebhook(raw, Math.floor(Date.now() / 1000) - 600)), false);
  assert.equal(verifyCardWebhook(raw, 'garbage'), false);
});

test('card payments: terminal paired to a register, gateway-approved intents only, declines make no sale', async () => {
  const Q = { slug: `test-q-${run}`, email: `owner-q-${run}@example.test` };
  await signup(Q);
  const api = (path, method = 'GET', body) => call(path, { token: Q.token, method, body });
  cardGateway.webhookUrl = `${base}/api/card-webhooks/stripe`;
  assert.equal((await api('/shifts/open', 'POST', { register_id: Q.register, opening_float_cents: 0 })).status, 201);
  const sell = (payments) => api('/sales', 'POST', { register_id: Q.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: Q.product, qty: 1 }], payments });
  // Without a terminal: a standalone card machine, recorded as before.
  assert.equal((await sell([{ method: 'card', amount_cents: 1100 }])).status, 201);

  assert.equal((await api('/card-payments/terminals', 'POST', { register_id: Q.register, registration_code: 'bad code' })).status, 400);
  const term = await api('/card-payments/terminals', 'POST', { register_id: Q.register, registration_code: 'sepia-cerulean-aqua' });
  assert.equal(term.status, 201, JSON.stringify(term.data));
  assert.match(term.data.terminal_ref, /^tmr_/);
  assert.equal((await api('/card-payments/terminals', 'POST', { register_id: Q.register, registration_code: 'one-two-three' })).status, 409);

  // Now cards must go through the terminal.
  const before = (await adminPool.query('SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1', [Q.id])).rows[0].n;
  assert.equal((await sell([{ method: 'card', amount_cents: 1100 }])).status, 402);
  // Approved: the gateway's signed webhook marks it succeeded.
  const pi = await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 1100 });
  assert.equal(pi.status, 201);
  assert.equal(pi.data.status, 'processing');
  assert.equal((await sell([{ method: 'card', amount_cents: 1100, intent_id: pi.data.id }])).status, 402, 'not approved yet');
  const approved = await api(`/card-payments/intents/${pi.data.id}/simulate`, 'POST', { outcome: 'approve', brand: 'mastercard', last4: '5454' });
  assert.equal(approved.data.status, 'succeeded', JSON.stringify(approved.data));
  assert.equal(approved.data.card_last4, '5454');
  assert.equal((await sell([{ method: 'card', amount_cents: 1000, intent_id: pi.data.id }, { method: 'cash', amount_cents: 100 }])).status, 400, 'amount must match');
  const ok = await sell([{ method: 'card', amount_cents: 1100, intent_id: pi.data.id }]);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const pay = ok.data.payments.find((p) => p.method === 'card');
  assert.equal(pay.card_brand, 'mastercard');
  assert.equal(pay.card_last4, '5454');
  assert.match(pay.reference, /^pi_/);
  assert.equal((await sell([{ method: 'card', amount_cents: 1100, intent_id: pi.data.id }])).status, 409, 'one payment, one sale');

  // Declined: no sale.
  const d = await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 1100 });
  const declined = await api(`/card-payments/intents/${d.data.id}/simulate`, 'POST', { outcome: 'decline' });
  assert.equal(declined.data.status, 'failed');
  assert.match(declined.data.failure_reason, /declined/);
  const refused = await sell([{ method: 'card', amount_cents: 1100, intent_id: d.data.id }]);
  assert.equal(refused.status, 402);
  assert.match(refused.data.error, /not approved/);
  // Cancelled at the till.
  const c = await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 500 });
  assert.equal((await api(`/card-payments/intents/${c.data.id}/cancel`, 'POST')).data.status, 'canceled');
  assert.equal((await api(`/card-payments/intents/${c.data.id}/simulate`, 'POST', {})).status, 409);
  // Gateway down: the till is told, nothing is charged.
  cardGateway.down = true;
  assert.equal((await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 500 })).status, 502);
  cardGateway.down = false;
  // A webhook that is not from the gateway is refused.
  const forged = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: 'pi_x', status: 'succeeded' } } });
  assert.equal((await fetch(`${base}/api/card-webhooks/stripe`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': 't=1,v1=00' }, body: forged })).status, 400);
  // Only one sale came from all of that (the approved one).
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1', [Q.id])).rows[0].n, before + 1);

  // Charged but never used for a sale: refunded automatically.
  const orphan = await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 700 });
  await api(`/card-payments/intents/${orphan.data.id}/simulate`, 'POST', { outcome: 'approve' });
  await adminPool.query("UPDATE card_payment_intents SET updated_at = now() - interval '1 hour' WHERE id = $1", [orphan.data.id]);
  assert.ok(await refundOrphans() >= 1);
  assert.equal((await api(`/card-payments/intents/${orphan.data.id}`)).data.status, 'refunded');
  assert.ok(cardGateway.refunds.some((r) => r.amount === 700));
  // A missed webhook: the till asks the gateway directly.
  const missed = await api('/card-payments/intents', 'POST', { register_id: Q.register, amount_cents: 1100 });
  const url = cardGateway.webhookUrl;
  cardGateway.webhookUrl = null;
  await api(`/card-payments/intents/${missed.data.id}/simulate`, 'POST', { outcome: 'approve' });
  cardGateway.webhookUrl = url;
  assert.equal((await api(`/card-payments/intents/${missed.data.id}`)).data.status, 'processing');
  assert.equal((await api(`/card-payments/intents/${missed.data.id}?sync=1`)).data.status, 'succeeded');
  // Offline sales are still recorded and captured later (US-903).
  const off = await sell([{ method: 'card', amount_cents: 1100, offline_card: true }]);
  assert.equal(off.status, 402, 'online sale without the terminal is refused');
});

// ---------------------------------------------------------------- US-1204 PCI scope

test('card number detection: Luhn and scheme prefixes, masking keeps first six and last four', () => {
  assert.equal(luhn('4242424242424242'), true);
  assert.equal(luhn('4242424242424241'), false);
  assert.deepEqual(findPans('pay 4111 1111 1111 1111 now').map((p) => p.digits), ['4111111111111111']);
  assert.equal(findPans('5555-5555-5555-4444').length, 1);
  assert.equal(findPans('amex 378282246310005').length, 1);
  assert.equal(findPans('+233 24 412 3456').length, 0, 'phone numbers');
  assert.equal(findPans('order 1234567890123').length, 0, 'no card prefix');
  assert.equal(findPans('4242424242424241').length, 0, 'bad check digit');
  assert.equal(findPans('41234567-4123-4123-8123-412345678901').length, 0, 'ids are not card numbers');
  assert.equal(findPans('4111-1111-1111-1111').length, 1);
  assert.equal(findPans('3782 822463 10005').length, 1, 'Amex grouping');
  assert.equal(maskPans('card 4111111111111111 x'), 'card 411111******1111 x');
});

test('card numbers: refused everywhere, never stored, masked in logs; SAQ A tracked', async () => {
  const api = (path, method = 'GET', body) => call(path, { token: A.token, method, body });
  const PAN = '4111111111111111';
  const refused = async (path, body, method = 'POST') => {
    const r = await api(path, method, body);
    assert.equal(r.status, 400, `${path} ${JSON.stringify(r.data)}`);
    assert.equal(r.data.card_number_refused, true);
  };
  await refused('/customers', { name: `Pat ${PAN}`, phone: '0244 555 123' });
  await refused('/customers', { name: 'Pat', phone: '0244 555 124', notes: 'card 4111-1111-1111-1111' });
  await refused('/sales', { register_id: A.register, idempotency_key: crypto.randomUUID(), lines: [{ product_id: A.product, qty: 1 }],
    payments: [{ method: 'card', amount_cents: 1100, reference: PAN }] });
  await refused('/sales', { register_id: A.register, idempotency_key: crypto.randomUUID(), note: `paid with ${PAN}`, lines: [], payments: [] });
  await refused('/products', { name: 'Gift card', sku: 'GC-1', price: '1', description: PAN });
  await refused(`/customers?search=${PAN}`, undefined, 'GET');
  const csv = await api('/products/import', 'POST', { csv: `name,sku,price,barcode\nCard ${PAN},X-1,1,\n`, dry_run: true });
  assert.equal(csv.status, 400);
  // Long numbers that are not card numbers still work: phones and barcodes.
  const ean = '4222222222222'; // a 13-digit barcode that also passes the Luhn check
  assert.equal(findPans(ean).length, 1);
  const p = await api('/products', 'POST', { name: 'Pencil', sku: `PEN-${run}`, price: '1', barcode: ean });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  assert.equal((await api(`/products?q=${ean}`)).status, 200);

  // Nothing that looks like that card number anywhere in the database.
  const cols = (await adminPool.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('text', 'jsonb', 'character varying')`)).rows;
  for (const c of cols) {
    const n = (await adminPool.query(`SELECT count(*)::int AS n FROM "${c.table_name}" WHERE "${c.column_name}"::text LIKE $1`, [`%${PAN}%`])).rows[0].n;
    assert.equal(n, 0, `${c.table_name}.${c.column_name}`);
  }

  // Logs are masked.
  const out = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => { out.push(String(chunk)); return true; };
  try {
    console.error(`gateway said ${PAN} was declined`);
    console.error(new Error(`failed for 5555 5555 5555 4444`));
  } finally {
    process.stderr.write = write;
  }
  assert.ok(out.join('').includes('411111******1111'));
  assert.ok(!out.join('').includes(PAN));
  assert.ok(!out.join('').includes('5555 5555 5555 4444'));

  // The annual SAQ A is tracked by the platform team.
  const admin = (await call('/auth/login', { method: 'POST', body: { email: `padmin-${run}@example.test`, password: 'admin-pass-1' } })).data.token;
  assert.ok(admin);
  const before = (await call('/platform/compliance', { token: admin })).data.find((x) => x.kind === 'pci_saq_a');
  assert.equal(typeof before.overdue, 'boolean');
  assert.equal((await call('/platform/compliance', { token: admin, method: 'POST', body: { kind: 'pci_saq_a', completed_at: '2999-01-01' } })).status, 400);
  const rec = await call('/platform/compliance', { token: admin, method: 'POST', body: { kind: 'pci_saq_a', notes: 'Gateway AOC current' } });
  assert.equal(rec.status, 201);
  const after = (await call('/platform/compliance', { token: admin })).data.find((x) => x.kind === 'pci_saq_a');
  assert.equal(after.overdue, false);
  assert.equal((await call('/platform/compliance', { token: A.token })).status, 403);
  await adminPool.query('DELETE FROM compliance_attestations WHERE id = $1', [rec.data.id]);
});

// ---------------------------------------------------------------- US-1303 per-tenant metrics and errors

test('observability maths: percentiles from latency buckets, error fingerprints group repeats', () => {
  assert.equal(percentile([0, 0, 0, 0, 0, 0, 0, 0, 0], 0.95), null);
  assert.equal(percentile([90, 5, 0, 0, 5, 0, 0, 0, 0], 0.5), 25);
  assert.equal(percentile([90, 5, 0, 0, 5, 0, 0, 0, 0], 0.95), 50);
  assert.equal(percentile([90, 5, 0, 0, 5, 0, 0, 0, 0], 0.99), 500);
  const a = fingerprint(new Error('Sale 4f1c2e3a-0000-4000-8000-000000000001 failed after 12 tries'), 'POST /api/sales');
  const b = fingerprint(new Error('Sale 9a9a9a9a-0000-4000-8000-000000000002 failed after 3 tries'), 'POST /api/sales');
  assert.equal(a, b);
  assert.notEqual(a, fingerprint(new Error('Something else'), 'POST /api/sales'));
});

test('per-tenant health: requests and errors tagged with the business, latency, sync backlog, alerts', async () => {
  const api = (path, opts = {}) => fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${A.token}`, ...opts.headers } });
  const r = await api('/products', { headers: { 'X-Request-Id': 'trace-abc-123' } });
  assert.equal(r.headers.get('x-request-id'), 'trace-abc-123');
  assert.match((await api('/sales')).headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  for (let i = 0; i < 3; i++) await api(`/sales?kind=sale&n=${i}`);

  // A burst of server errors and slow responses for business B, and a sync backlog.
  for (let i = 0; i < 25; i++) recordMetric({ tenantId: B.id, route: 'POST /api/sales', status: i < 5 ? 500 : 201, ms: i < 3 ? 4000 : 40 });
  await captureError(Object.assign(new Error('Payment gateway timed out after 30000 ms'), { stack: 'Error: x\n    at charge (/app/src/cardGateway.js:10:5)' }),
    { method: 'POST', route: { path: '/' }, baseUrl: '/api/sales', path: '/', auth: { tenantId: B.id, memberId: null }, id: 'req-b-1' }, 500);
  await captureError(Object.assign(new Error('Payment gateway timed out after 31000 ms'), { stack: 'Error: x\n    at charge (/app/src/cardGateway.js:10:9)' }),
    { method: 'POST', route: { path: '/' }, baseUrl: '/api/sales', path: '/', auth: { tenantId: B.id }, id: 'req-b-2' }, 500);
  await adminPool.query('UPDATE registers SET queued_sales = 30 WHERE id = $1', [B.register]);
  await flushMetrics();

  const admin = (await call('/auth/login', { method: 'POST', body: { email: `padmin-${run}@example.test`, password: 'admin-pass-1' } })).data.token;
  assert.equal((await call('/platform/health', { token: A.token })).status, 403);
  const h = (await call('/platform/health?minutes=15', { token: admin })).data;
  const a = h.tenants.find((t) => t.tenant_id === A.id);
  assert.ok(a.requests >= 5, JSON.stringify(a));
  assert.ok(a.p50_ms !== null);
  const b = h.tenants.find((t) => t.tenant_id === B.id);
  assert.ok(b.requests >= 25);
  assert.ok(b.errors_5xx >= 5);
  assert.ok(b.error_rate_pct >= 5);
  assert.equal(b.sync_backlog, 30);
  assert.ok(b.alerts.some((x) => x.startsWith('error rate')), JSON.stringify(b.alerts));
  assert.ok(b.alerts.some((x) => x.includes('waiting to sync')));
  assert.equal(h.tenants.indexOf(b) < h.tenants.indexOf(a), true, 'businesses with errors first');

  const d = (await call(`/platform/health/${B.id}?minutes=15`, { token: admin })).data;
  assert.equal(d.series.length, 15);
  assert.ok(d.series.reduce((t, s) => t + s.requests, 0) >= 25);
  assert.equal(d.routes[0].route, 'POST /api/sales');
  const grouped = d.errors.find((e) => e.message.startsWith('Payment gateway timed out'));
  assert.equal(grouped.occurrences, 2, 'same error, one group');
  assert.equal(grouped.last_request_id, 'req-b-2');
  assert.equal(d.registers.find((x) => x.queued_sales === 30).queued_sales, 30);
  // Requests are grouped by route pattern, not by id.
  const routesA = (await adminPool.query('SELECT DISTINCT route FROM tenant_request_metrics WHERE tenant_id = $1', [A.id])).rows.map((x) => x.route);
  assert.ok(routesA.includes('GET /api/sales'), JSON.stringify(routesA));
  assert.ok(!routesA.some((x) => /[0-9a-f]{8}-[0-9a-f]{4}-/.test(x)), 'no ids in route names');
  await adminPool.query('UPDATE registers SET queued_sales = 0 WHERE id = $1', [B.register]);
});

// ---------------------------------------------------------------- US-905 zero-downtime deployments

test('zero downtime: readiness gates traffic; a stopping instance finishes in-flight requests first', async () => {
  const ready = await fetch(`${base}/api/ready`);
  assert.equal(ready.status, 200);
  const body = await ready.json();
  assert.equal(body.checks.migrations, true);
  assert.equal(body.checks.database, true);
  // A migration this build expects but the database lacks: not ready.
  await adminPool.query("DELETE FROM schema_migrations WHERE name = '039_observability.sql'");
  try {
    const r = await readiness();
    assert.equal(r.ready, false);
    assert.deepEqual(r.checks.missing_migrations, ['039_observability.sql']);
  } finally {
    await adminPool.query("INSERT INTO schema_migrations (name) VALUES ('039_observability.sql') ON CONFLICT DO NOTHING");
  }

  // A second instance, as during a release: a request is in flight when SIGTERM arrives.
  const other = createApp().listen(0);
  await new Promise((r) => other.once('listening', r));
  const port = other.address().port;
  const payload = JSON.stringify({ email: 'nobody@example.test', password: 'x' });
  let req;
  const answered = new Promise((resolve) => {
    req = http.request({ port, method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } },
      (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (err) => resolve(err.code));
  });
  req.write(payload.slice(0, 10)); // the body is still arriving
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(lifecycle.inFlight >= 1);
  try {
    let drained = false;
    const stopping = drain(other, { graceMs: 5000 }).then(() => { drained = true; });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(lifecycle.draining, true);
    assert.equal((await readiness()).ready, false, 'the load balancer stops sending traffic');
    assert.equal((await fetch(`${base}/api/ready`)).status, 503);
    assert.equal(drained, false, 'waits for the request in flight');
    req.end(payload.slice(10));
    await stopping;
    assert.equal(drained, true);
    assert.equal(await answered, 401, 'the in-flight request was answered, not dropped');
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`), 'no new connections after shutdown');
  } finally {
    lifecycle.draining = false;
  }
  assert.equal((await fetch(`${base}/api/ready`)).status, 200);
});

// ---------------------------------------------------------------- US-1202 encryption in transit and at rest

test('encryption: vault-mounted secrets, TLS to the database, HTTPS only, encrypted backups', async () => {
  // Secrets come from files (the vault); production refuses plain environment variables.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
  fs.writeFileSync(path.join(dir, 'jwt'), 'from-the-vault-0123456789abcdef0123456789\n');
  assert.equal(readSecret('JWT_SECRET', { env: { JWT_SECRET_FILE: path.join(dir, 'jwt') } }), 'from-the-vault-0123456789abcdef0123456789');
  assert.equal(readSecret('JWT_SECRET', { env: { JWT_SECRET: 'dev-value' } }), 'dev-value');
  assert.throws(() => readSecret('JWT_SECRET', { env: { JWT_SECRET: 'dev-value', SECRETS_REQUIRE_FILES: '1' } }), /requires JWT_SECRET_FILE/);
  assert.throws(() => readSecret('JWT_SECRET', { env: { JWT_SECRET_FILE: path.join(dir, 'missing') } }), /Cannot read secret/);
  assert.equal(readSecret('X', { required: false, env: {} }), null);
  assert.match(weakSecret('JWT_SECRET', 'change-me-to-a-long-random-string'), /example value/);
  assert.match(weakSecret('JWT_SECRET', 'short'), /32 characters/);
  fs.rmSync(dir, { recursive: true });

  // The database connection is TLS (1.2+) with the server's certificate verified; plain connections are refused.
  assert.equal(dbSsl({}), false);
  assert.throws(() => dbSsl({ DB_SSL: 'verify-full' }), /DB_SSL_CA/);
  assert.equal(config.db.sslMode, 'verify-full');
  const conn = (await adminPool.query('SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0];
  assert.equal(conn.ssl, true);
  assert.match(conn.version, /TLSv1\.[23]/);
  const plain = new pg.Client({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.ownerUser, password: config.db.ownerPassword, ssl: false });
  await assert.rejects(plain.connect(), /no pg_hba.conf entry|SSL off/);
  const wrongCa = new pg.Client({ host: config.db.host, port: config.db.port, database: config.db.database, user: config.db.ownerUser, password: config.db.ownerPassword,
    ssl: { rejectUnauthorized: true } });
  await assert.rejects(wrongCa.connect(), /certificate/, 'an unknown server certificate is rejected');

  // HTTPS only behind the TLS proxy: plain HTTP is redirected, HTTPS gets HSTS, health checks stay reachable.
  const saved = { trustProxy: config.trustProxy, forceHttps: config.forceHttps };
  Object.assign(config, { trustProxy: true, forceHttps: true });
  const srv = createApp().listen(0);
  Object.assign(config, saved);
  try {
    await new Promise((r) => srv.once('listening', r));
    const u = `http://127.0.0.1:${srv.address().port}`;
    const redirect = await fetch(`${u}/api/products?x=1`, { redirect: 'manual' });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get('location'), `${config.appUrl}/api/products?x=1`);
    const secure = await fetch(`${u}/api/public/regions`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(secure.status, 200);
    assert.match(secure.headers.get('strict-transport-security'), /max-age=31536000/);
    assert.equal((await fetch(`${u}/api/health`)).status, 200);
    assert.equal((await fetch(`${u}/api/health`)).headers.get('strict-transport-security'), null);
  } finally {
    srv.close();
  }

  // Backups are encrypted before they reach storage (envelope encryption) and read back intact.
  const sealed = encryptBackup(Buffer.from('hello'));
  assert.equal(decryptBackup(sealed.bytes, sealed.wrappedKey).toString(), 'hello');
  assert.throws(() => decryptBackup(sealed.bytes, sealed.wrappedKey, crypto.randomBytes(32)), 'another master key cannot open it');
  const tampered = Buffer.from(sealed.bytes); tampered[tampered.length - 1] ^= 1;
  assert.throws(() => decryptBackup(tampered, sealed.wrappedKey), 'tampering is detected');
  assert.equal(masterKey('ab'.repeat(32)).length, 32);
  assert.throws(() => masterKey('too-short'), /32 bytes/);

  const backup = await backupTenant(A.id);
  assert.equal(backup.status, 'completed', backup.error);
  assert.equal(backup.encryption, 'aes-256-gcm');
  const stored = backupStore.get(backup.location, backup.object_key);
  assert.equal(stored.subarray(0, 4).toString(), 'TCB1');
  assert.throws(() => zlib.gunzipSync(stored), 'storage holds ciphertext only');
  assert.ok(!stored.includes(Buffer.from('"products"')));
  const data = await readBackup(backup.id);
  assert.ok(data.products.some((p) => p.id === A.product), 'the backup restores the business data');
  stored[10] ^= 1;
  await assert.rejects(readBackup(backup.id), /checksum/);
  stored[10] ^= 1;
  const viaApi = await call('/data-region/backup', { method: 'POST', token: A.token });
  assert.equal(viaApi.status, 201);
  assert.equal(viaApi.data.wrapped_key, undefined, 'the wrapped key never leaves the server');
  assert.equal((await call('/data-region', { token: A.token })).data.backups[0].encryption, 'aes-256-gcm');

  // The platform console reports what is encrypted.
  const admin = (await call('/auth/login', { method: 'POST', body: { email: `padmin-${run}@example.test`, password: 'admin-pass-1' } })).data.token;
  assert.equal((await call('/platform/security', { token: A.token })).status, 403);
  const sec = (await call('/platform/security', { token: admin })).data;
  assert.equal(sec.database.encrypted, true);
  assert.equal(sec.database.ssl_mode, 'verify-full');
  assert.ok(sec.backups.encrypted >= 1);
  assert.equal(sec.secrets.JWT_SECRET, 'environment');
  assert.ok(sec.warnings.some((w) => w.includes('JWT_SECRET')), 'secrets outside the vault are flagged');
});

// ---------------------------------------------------------------- US-1203 point-in-time recovery

test('point-in-time recovery: WAL archived continuously, 7-day window from base backups, restore test tracked', async () => {
  const setting = async (n) => (await adminPool.query(`SELECT current_setting($1) AS v`, [n])).rows[0].v;
  assert.equal(await setting('archive_mode'), 'on');
  assert.equal(await setting('wal_level'), 'replica');
  assert.equal(await setting('archive_timeout'), '1min');
  // A finished WAL segment reaches the archive.
  const before = (await adminPool.query('SELECT archived_count FROM pg_stat_archiver')).rows[0].archived_count;
  await adminPool.query('INSERT INTO restore_test_markers (token) VALUES ($1)', [`api-test-${run}`]);
  const seg = (await adminPool.query('SELECT pg_walfile_name(pg_switch_wal()) AS f')).rows[0].f;
  let archived = false;
  for (let i = 0; i < 40 && !archived; i++) {
    const a = (await adminPool.query('SELECT archived_count, last_archived_wal FROM pg_stat_archiver')).rows[0];
    archived = a.archived_count > before && a.last_archived_wal >= seg;
    if (!archived) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(archived, 'the segment was archived');
  await adminPool.query('DELETE FROM restore_test_markers WHERE token = $1', [`api-test-${run}`]);

  // The window runs from the oldest kept base backup to the last archived WAL.
  const label = `test-${run}`;
  await adminPool.query(`INSERT INTO pitr_base_backups (label, started_at, finished_at, size_bytes)
    VALUES ($1, now() - interval '8 days 1 minute', now() - interval '8 days', 1048576)`, [label]);
  try {
    const admin = (await call('/auth/login', { method: 'POST', body: { email: `padmin-${run}@example.test`, password: 'admin-pass-1' } })).data.token;
    assert.equal((await call('/platform/pitr', { token: A.token })).status, 403);
    const p = (await call('/platform/pitr', { token: admin })).data;
    assert.equal(p.settings.archive_mode, 'on');
    assert.ok(p.window.days >= 7.9, JSON.stringify(p.window));
    assert.ok(p.base_backups.some((b) => b.label === label));
    assert.ok(!p.alerts.some((a) => a.includes('recovery window')), JSON.stringify(p.alerts));
    assert.ok(!p.alerts.some((a) => a.includes('archiving is')), JSON.stringify(p.alerts));
    // Only that old backup: none in the last day is flagged.
    await adminPool.query('UPDATE pitr_base_backups SET deleted_at = now() WHERE label <> $1 AND deleted_at IS NULL RETURNING label', [label]).then(async (r) => {
      try {
        const q = (await call('/platform/pitr', { token: admin })).data;
        assert.ok(q.alerts.includes('No base backup in the last 26 hours'), JSON.stringify(q.alerts));
      } finally {
        await adminPool.query('UPDATE pitr_base_backups SET deleted_at = NULL WHERE label = ANY ($1)', [r.rows.map((x) => x.label)]);
      }
    });
    // A recorded restore test clears the overdue alert.
    await call('/platform/compliance', { method: 'POST', token: admin, body: { kind: 'restore_test', notes: 'api test' } });
    const after = (await call('/platform/pitr', { token: admin })).data;
    assert.equal(after.restore_test.overdue, false);
    assert.ok(!after.alerts.includes('The quarterly restore test is overdue'));
  } finally {
    await adminPool.query('DELETE FROM pitr_base_backups WHERE label = $1', [label]);
  }
});

// ---------------------------------------------------------------- US-1005 hardware plug and play

test('hardware: supported list, devices found by themselves, ESC/POS receipts, drawer, display, test print', async () => {
  // ESC/POS encoding of the app's receipt rows.
  const doc = [{ c: 'Kofi’s Corner', big: true }, { hr: true }, { l: '2 x GH₵ 5.00', r: 'GH₵ 10.00' }, { t: 'Café crème' }, { l: 'TOTAL', r: 'GHS 10.00', big: true }];
  const lines = layout(doc, 32);
  assert.equal(lines[0].text, "Kofi's Corner");
  assert.equal(lines[1].text, '-'.repeat(32));
  assert.equal(lines[2].text.length, 32);
  assert.match(lines[2].text, /^2 x GHC 5\.00 +GHC 10\.00$/);
  assert.equal(lines[3].text, 'Cafe creme');
  assert.equal(lines[4].text.length, 16, 'double-width rows use half the columns');
  assert.equal(toAscii('naïve → ok'), 'naive ? ok');
  const bytes = encodeReceipt(doc, { columns: 32, openDrawer: true });
  assert.deepEqual([...bytes.subarray(0, 2)], CMD.init);
  assert.ok(bytes.includes(Buffer.from(CMD.drawer)), 'drawer kick included for cash sales');
  assert.deepEqual([...bytes.subarray(-4)], CMD.cut);
  assert.ok(bytes.includes(Buffer.from('Cafe creme\n')));
  assert.equal(encodeDisplay(['Hello', 'TOTAL 10.00']).subarray(3).toString('latin1'), 'Hello'.padEnd(20) + 'TOTAL 10.00'.padEnd(20));
  assert.equal(matchUsb('04B8', 'printer').name.startsWith('Epson'), true);

  // Detection from the system's device tree (a fake /sys and /dev here).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  const sys = path.join(root, 'sys');
  const dev = path.join(root, 'dev');
  const usbDev = (name, vendor, product, label) => {
    const d = path.join(sys, 'bus/usb/devices', name);
    fs.mkdirSync(path.join(d, `${name}:1.0`), { recursive: true });
    fs.writeFileSync(path.join(d, 'idVendor'), `${vendor}\n`);
    fs.writeFileSync(path.join(d, 'idProduct'), `${product}\n`);
    fs.writeFileSync(path.join(d, 'product'), `${label}\n`);
    return path.join(d, `${name}:1.0`);
  };
  const link = (cls, entry, target) => { fs.mkdirSync(path.join(sys, 'class', cls, entry), { recursive: true }); fs.symlinkSync(target, path.join(sys, 'class', cls, entry, 'device')); };
  link('usbmisc', 'lp0', usbDev('1-1', '04b8', '0e28', 'TM-T20III'));
  link('usbmisc', 'lp1', usbDev('1-4', '9999', '0001', 'Cheap printer'));
  const serial = path.join(usbDev('1-2', '0403', '6001', 'FT232R USB UART'), 'ttyUSB0');
  fs.mkdirSync(serial);
  link('tty', 'ttyUSB0', serial);
  usbDev('1-3', '0c2e', '0b61', 'Voyager 1250g');
  fs.mkdirSync(path.join(dev, 'usb'), { recursive: true });
  for (const f of ['usb/lp0', 'usb/lp1', 'ttyUSB0']) fs.writeFileSync(path.join(dev, f), '');

  const found = detectDevices({ sysRoot: sys, devRoot: dev, supported: SUPPORTED_HARDWARE });
  const byId = Object.fromEntries(found.map((d) => [d.id, d]));
  assert.equal(byId['usb:lp0'].supported, true);
  assert.match(byId['usb:lp0'].model, /Epson/);
  assert.equal(byId['usb:lp0'].drawer, true, 'the drawer is driven through the printer');
  assert.equal(byId['usb:lp1'].supported, false, 'an unlisted printer is still usable, flagged');
  assert.equal(byId['usb:lp1'].columns, 32);
  assert.equal(byId['serial:ttyUSB0'].kind, 'display');
  assert.equal(found.find((d) => d.kind === 'scanner').name, 'Voyager 1250g');

  // A network receipt printer (raw port 9100), found by discovery.
  const received = [];
  const printer = net.createServer((sock) => { const chunks = []; sock.on('data', (c) => chunks.push(c)); sock.on('close', () => { if (chunks.length) received.push(Buffer.concat(chunks)); }); });
  await new Promise((r) => printer.listen(0, '127.0.0.1', r));
  const pport = printer.address().port;
  assert.deepEqual(await discoverNetwork({ hosts: ['127.0.0.1'], port: pport }), [{ host: '127.0.0.1', port: pport }]);

  const origin = 'http://tillcloud.test';
  const helper = createHelper({ supported: SUPPORTED_HARDWARE, origins: [origin], detect: { sysRoot: sys, devRoot: dev } });
  await new Promise((r) => helper.server.listen(0, '127.0.0.1', r));
  const hu = `http://127.0.0.1:${helper.server.address().port}`;
  const post = (p, body, headers = { Origin: origin }) => fetch(`${hu}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    const st = await (await fetch(`${hu}/status`, { headers: { Origin: origin } })).json();
    assert.ok(st.devices.some((d) => d.id === 'usb:lp0'));
    assert.equal(st.devices[0].path, undefined, 'device paths stay on the computer');
    // Only the TillCloud web app may use the hardware.
    assert.equal((await post('/drawer', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/drawer', {}, {})).status, 403);
    const pre = await fetch(`${hu}/print`, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Private-Network': 'true' } });
    assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
    assert.equal(pre.headers.get('access-control-allow-origin'), origin);

    // Test print on the USB printer: written to its device file.
    const tp = await (await post('/test-print', { printer: 'usb:lp0', info: { business: 'Kofi’s Corner', register: 'Front till' } })).json();
    assert.equal(tp.ok, true, JSON.stringify(tp));
    const usbOut = fs.readFileSync(path.join(dev, 'usb/lp0'));
    assert.ok(usbOut.includes(Buffer.from('TillCloud test print')));
    assert.ok(usbOut.includes(Buffer.from("Kofi's Corner")));

    // Network printers appear after a scan; a receipt and a drawer kick go to them.
    const rs = await (await post('/rescan', { network: true, hosts: ['127.0.0.1'], port: pport })).json();
    const netId = `net:127.0.0.1:${pport}`;
    assert.ok(rs.devices.some((d) => d.id === netId));
    const pr = await post('/print', { printer: netId, doc, open_drawer: true });
    assert.equal(pr.status, 200);
    await post('/drawer', { printer: netId });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(received[0].includes(Buffer.from('Cafe creme')));
    assert.ok(received[0].includes(Buffer.from(CMD.drawer)));
    assert.deepEqual([...received[1]], CMD.drawer);
    assert.equal((await post('/print', { printer: netId, doc: 'nope' })).status, 400);

    // The customer display: the pole display and the second-screen page both update.
    const es = await fetch(`${hu}/display/events`);
    const reader = es.body.getReader();
    await reader.read();
    await post('/display', { lines: ['1 x Milo 400g', 'TOTAL GHS 32.50'] });
    const ev = new TextDecoder().decode((await reader.read()).value);
    assert.match(ev, /Milo 400g/);
    await reader.cancel();
    assert.ok(fs.readFileSync(path.join(dev, 'ttyUSB0')).includes(Buffer.from('1 x Milo 400g')));
    assert.match(await (await fetch(`${hu}/display`)).text(), /Customer display/);
    // A printer that cannot be reached gives a clear error, not a hang.
    printer.close();
    const gone = await post('/print', { printer: netId, doc });
    assert.equal(gone.status, 502);
  } finally {
    helper.server.close();
    printer.close();
    fs.rmSync(root, { recursive: true });
  }

  // The app: supported list, the helper download set up for this deployment, the register's report.
  const pub = (await call('/public/hardware')).data;
  assert.ok(pub.supported.some((h) => h.kind === 'drawer'));
  assert.equal(pub.helper.port, 9101);
  const dl = await fetch(`${base}${'/api/public/hardware/tillcloud-helper.mjs'}`);
  assert.match(dl.headers.get('content-disposition'), /tillcloud-helper\.mjs/);
  const src = await dl.text();
  assert.ok(!src.includes('/*SUPPORTED_HARDWARE*/') && src.includes('"usb_vendors"'));
  assert.ok(src.includes(`const ORIGIN = ${JSON.stringify(new URL(config.appUrl).origin)}`));

  const report = await call(`/registers/${A.register}/hardware`, { method: 'POST', token: A.token, body: { helper_version: '1.0.0', devices: [
    { id: 'usb:lp0', kind: 'printer', name: 'TM-T20III', model: 'Epson', connection: 'USB', supported: true, path: '/dev/usb/lp0' }] } });
  assert.equal(report.status, 200);
  assert.equal(report.data.devices[0].path, undefined);
  const reg = (await call('/registers/status', { token: A.token })).data.registers.find((r) => r.id === A.register);
  assert.equal(reg.hardware.devices[0].name, 'TM-T20III');
  assert.equal((await call(`/registers/${A.register}/hardware`, { method: 'POST', token: A.token, body: { devices: 'x' } })).status, 400);
});

// ---------------------------------------------------------------- TE-02 event-based sales ledger

test('sales ledger: every sale, refund, payment outcome and void is an append-only, hash-chained event', async () => {
  // A fresh business (other tests move sales back in time to build history).
  const R = { slug: `test-r-${run}`, email: `owner-r-${run}@example.test` };
  await signup(R);
  assert.equal((await call('/shifts/open', { token: R.token, method: 'POST', body: { register_id: R.register, opening_float_cents: 0 } })).status, 201);
  const before = (await call('/sales/ledger/verify', { token: R.token })).data;
  assert.equal(before.ok, true, JSON.stringify(before));

  const sale = await call('/sales', { token: R.token, method: 'POST', body: { idempotency_key: crypto.randomUUID(), register_id: R.register,
    lines: [{ product_id: R.product, qty: 2 }], payments: [{ method: 'cash', amount_cents: 100000 }] } });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  const refund = await call(`/sales/${sale.data.id}/refund`, { token: R.token, method: 'POST',
    body: { register_id: R.register, method: 'cash', reason: 'Changed mind', lines: [{ line_id: sale.data.lines[0].id, qty: 1 }] } });
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  assert.equal((await call('/sales/void', { token: R.token, method: 'POST', body: { register_id: R.register, reason: 'Customer left', total_cents: 900 } })).status, 204);

  const feed = (await call(`/sales/ledger?after=${before.events}`, { token: R.token })).data;
  const types = feed.events.map((e) => e.event_type);
  assert.deepEqual(types, ['sale.completed', 'refund.completed', 'basket.voided']);
  const [s, r, v] = feed.events;
  assert.equal(s.seq, before.events + 1, 'gapless per-business sequence');
  assert.equal(s.sale_id, sale.data.id);
  assert.equal(s.amount_cents, sale.data.total_cents);
  assert.equal(s.payload.lines[0].qty, 2, 'written at commit, with its lines');
  assert.equal(s.payload.payments[0].method, 'cash');
  assert.equal(s.payload.customer_email, undefined, 'no personal data in the ledger');
  assert.equal(r.amount_cents, refund.data.total_cents);
  assert.ok(r.amount_cents < 0);
  assert.equal(r.payload.original_sale_id, sale.data.id);
  assert.equal(v.payload.reason, 'Customer left');
  assert.equal(v.register_id, R.register);
  assert.equal(feed.next, v.seq);

  // A payment outcome after the sale (an offline card captured later) is its own event.
  const pay = (await adminPool.query('SELECT id FROM payments WHERE sale_id = $1', [sale.data.id])).rows[0];
  await adminPool.query("UPDATE payments SET capture_status = 'pending' WHERE id = $1", [pay.id]);
  await adminPool.query("UPDATE payments SET capture_status = 'captured' WHERE id = $1", [pay.id]);
  const after = (await call(`/sales/ledger?after=${v.seq}`, { token: R.token })).data.events;
  assert.deepEqual(after.map((e) => e.event_type), ['payment.captured']);

  // Reports and the ledger agree; the chain is intact.
  const ok = (await call('/sales/ledger/verify', { token: R.token })).data;
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.ledger_net_cents, ok.sales_net_cents);
  assert.equal(ok.events, before.events + 4);

  // Append-only: the application cannot write, change or remove events, nor call the internals.
  await assert.rejects(withTenant(R.id, (c) => c.query('UPDATE sales_ledger SET amount_cents = 0 WHERE sale_id = $1', [sale.data.id])), /permission denied/);
  await assert.rejects(withTenant(R.id, (c) => c.query('DELETE FROM sales_ledger WHERE sale_id = $1', [sale.data.id])), /permission denied/);
  await assert.rejects(withTenant(R.id, (c) => c.query(
    "SELECT ledger_append($1, 'sale.completed', NULL, NULL, NULL, 1, now(), '{}')", [B.id])), /permission denied/);
  await assert.rejects(withTenant(R.id, (c) => c.query('UPDATE sales SET total_cents = 1 WHERE id = $1', [sale.data.id])), /record a refund instead/);
  await assert.rejects(withTenant(R.id, (c) => c.query('UPDATE payments SET amount_cents = 1 WHERE sale_id = $1', [sale.data.id])), /record a refund instead/);
  // Each business sees only its own events.
  const bSales = new Set((await adminPool.query('SELECT id FROM sales WHERE tenant_id = $1', [B.id])).rows.map((x) => x.id));
  assert.ok(!(await call('/sales/ledger?limit=1000', { token: R.token })).data.events.some((e) => bSales.has(e.sale_id)));

  // An edit behind the application's back (even by the database owner) breaks the chain and is found.
  await adminPool.query('UPDATE sales_ledger SET amount_cents = amount_cents + 100 WHERE tenant_id = $1 AND seq = $2', [R.id, s.seq]);
  try {
    const bad = (await call('/sales/ledger/verify', { token: R.token })).data;
    assert.equal(bad.ok, false);
    assert.equal(bad.first_bad_seq, s.seq);
    assert.equal(bad.bad_hash, 1);
    assert.notEqual(bad.ledger_net_cents, bad.sales_net_cents);
  } finally {
    await adminPool.query('UPDATE sales_ledger SET amount_cents = amount_cents - 100 WHERE tenant_id = $1 AND seq = $2', [R.id, s.seq]);
  }
  assert.equal((await call('/sales/ledger/verify', { token: R.token })).data.ok, true);
});

// ---------------------------------------------------------------- TE-03 idempotency keys on all write APIs

async function keyCountSettled(key) {
  let n;
  for (let i = 0; i < 40; i++) {
    n = (await adminPool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key])).rows[0].n;
    if (n === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  return n;
}

test('idempotency keys: a retried write is applied once and answered with the first result', async () => {
  const send = (token, path, body, key, method = 'POST') => fetch(`${base}/api${path}`, { method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(body) });
  const count = async (sku) => (await adminPool.query('SELECT count(*)::int AS n FROM products WHERE tenant_id = $1 AND sku = $2', [A.id, sku])).rows[0].n;
  const key = crypto.randomUUID();
  const product = { name: 'Retry widget', sku: `IDEM-${run}`, price: '3.00' };

  const first = await send(A.token, '/products', product, key);
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(first.headers.get('idempotent-replayed'), null);
  const again = await send(A.token, '/products', product, key);
  assert.equal(again.status, 201);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(await again.json(), firstBody, 'the first result, not a second product');
  assert.equal(await count(product.sku), 1);
  // Without a key the write is not protected (the duplicate SKU is refused by the route itself).
  assert.equal((await send(A.token, '/products', product)).status, 409);

  // The same key for a different request is refused.
  assert.equal((await send(A.token, '/products', { ...product, name: 'Other' }, key)).status, 422);
  assert.equal((await send(A.token, '/products', product, 'short')).status, 400);
  // Keys belong to the caller: another business's identical key is independent.
  const S = { slug: `test-s-${run}`, email: `owner-s-${run}@example.test` };
  await signup(S);
  const bFirst = await send(S.token, '/products', product, key);
  assert.equal(bFirst.status, 201, await bFirst.clone().text());
  assert.equal(bFirst.headers.get('idempotent-replayed'), null);

  // Client errors are replayed; errors a retry may fix (permissions, conflicts, server errors) are not kept.
  const badKey = crypto.randomUUID();
  assert.equal((await send(A.token, '/products', { name: '' }, badKey)).status, 400);
  assert.equal((await send(A.token, '/products', { name: '' }, badKey)).headers.get('idempotent-replayed'), 'true');
  const conflictKey = crypto.randomUUID();
  assert.equal((await send(A.token, '/products', product, conflictKey)).status, 409);
  // The key is released after the response has gone out, so wait for it briefly.
  assert.equal(await keyCountSettled(conflictKey), 0);

  // A retry while the first attempt is still running waits; an attempt abandoned by a crashed instance is taken over.
  const member = (await call('/auth/me', { token: A.token })).data.user.member_id
    || (await adminPool.query('SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND u.email = $2', [A.id, A.email])).rows[0].id;
  const busyKey = crypto.randomUUID();
  const busy = { name: 'Busy widget', sku: `IDEM2-${run}`, price: '1.00' };
  const hash = crypto.createHash('sha256').update(`POST /api/products\n`).update(JSON.stringify(busy)).digest('hex');
  await adminPool.query(`INSERT INTO idempotency_keys (scope, key, tenant_id, method, path, request_hash) VALUES ($1, $2, $3, 'POST', '/api/products', $4)`,
    [`member:${member}`, busyKey, A.id, hash]);
  const waiting = await send(A.token, '/products', busy, busyKey);
  assert.equal(waiting.status, 409);
  assert.equal(waiting.headers.get('retry-after'), '1');
  await adminPool.query("UPDATE idempotency_keys SET created_at = now() - interval '2 minutes' WHERE key = $1", [busyKey]);
  assert.equal((await send(A.token, '/products', busy, busyKey)).status, 201);
  assert.equal((await send(A.token, '/products', busy, busyKey)).headers.get('idempotent-replayed'), 'true');

  // Updates and deletes too.
  const putKey = crypto.randomUUID();
  const put1 = await send(A.token, `/products/${firstBody.id}`, { ...product, price: '4.00' }, putKey, 'PUT');
  assert.equal(put1.status, 200, await put1.clone().text());
  assert.equal((await send(A.token, `/products/${firstBody.id}`, { ...product, price: '4.00' }, putKey, 'PUT')).headers.get('idempotent-replayed'), 'true');

  // Kept for a day.
  await adminPool.query("UPDATE idempotency_keys SET created_at = now() - interval '25 hours' WHERE key = $1", [key]);
  assert.ok(await pruneIdempotencyKeys() >= 1);
  // The key is released after the response has gone out, so wait for it briefly.
  assert.equal(await keyCountSettled(key), 0);
});

// ---------------------------------------------------------------- TE-04 tenant-aware rate limiting and caching

test('noisy neighbours: each business has its own request allowance and cache', async () => {
  const T = { slug: `test-t-${run}`, email: `owner-t-${run}@example.test` };
  await signup(T);
  const plan = `test-tiny-${run}`;
  await adminPool.query(`INSERT INTO plans SELECT (jsonb_populate_record(NULL::plans, to_jsonb(p) || $1::jsonb)).* FROM plans p WHERE code = 'starter'`,
    [JSON.stringify({ code: plan, name: 'Tiny test plan', api_requests_per_minute: 40, api_max_concurrent: 2, sort_order: 99 })]);
  await adminPool.query('UPDATE tenants SET plan_code = $2 WHERE id = $1', [T.id, plan]);
  const get = (t, path) => fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${t.token}` } });
  setRateLimits(true);
  try {
    resetTenant(T.id);
    // A burst of a quarter of a minute's allowance (10 of 40), then 429 with Retry-After.
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await get(T, '/shifts/current?register_id=' + T.register)).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(200));
    const limited = await get(T, '/categories');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.match((await limited.json()).error, /too many requests/);
    // Other businesses are not affected.
    resetTenant(A.id);
    assert.equal((await get(A, '/categories')).status, 200);
    // The allowance refills steadily (40 a minute: one every 1.5 s).
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal((await get(T, '/categories')).status, 200);
    assert.equal(tenantState(T.id).plan.rate, 40);

    // At most api_max_concurrent requests at once.
    resetTenant(T.id);
    await get(T, '/categories');
    slotFor(T.id).inflight = 2;
    const busy = await get(T, '/categories');
    assert.equal(busy.status, 429);
    assert.match((await busy.json()).error, /in progress/);
    slotFor(T.id).inflight = 0;
    assert.ok(limitStats.limited >= 1 && limitStats.busy >= 1);

    // The product list is cached per business; the business's own writes refresh it.
    resetTenant(T.id);
    const url = `/products?store_id=${T.store}&till=1`;
    const first = await get(T, url);
    assert.equal(first.headers.get('x-cache'), 'MISS');
    const firstBody = await first.json();
    const second = await get(T, url);
    assert.equal(second.headers.get('x-cache'), 'HIT');
    assert.deepEqual(await second.json(), firstBody);
    assert.equal((await get(A, url)).headers.get('x-cache'), 'MISS', "another business never gets this one's entry");
    const added = await call('/products', { token: T.token, method: 'POST', body: { name: 'Fresh item', sku: `FRESH-${run}`, price: '2.00' } });
    assert.equal(added.status, 201);
    const third = await get(T, url);
    assert.equal(third.headers.get('x-cache'), 'MISS');
    assert.ok((await third.json()).some((p) => p.id === added.data.id), 'a write by the business is visible at once');
    // Changes made outside a request (webhooks, jobs) can drop the cache explicitly.
    assert.equal((await get(T, url)).headers.get('x-cache'), 'HIT');
    invalidateTenant(T.id);
    assert.equal((await get(T, url)).headers.get('x-cache'), 'MISS');

    const admin = (await call('/auth/login', { method: 'POST', body: { email: `padmin-${run}@example.test`, password: 'admin-pass-1' } })).data.token;
    const h = (await call('/platform/health', { token: admin })).data;
    assert.ok(h.limits.limited >= 1 && h.limits.hits >= 2);
  } finally {
    setRateLimits(false);
    await adminPool.query("UPDATE tenants SET plan_code = 'starter' WHERE id = $1", [T.id]);
    await adminPool.query('DELETE FROM plans WHERE code = $1', [plan]);
  }
});

// ---------------------------------------------------------------- local-first till (TE-06)

test('local-first till: sync rules back off, keep order and tell retries from verdicts', () => {
  // Exponential backoff with full jitter: between half and all of 2 s x 2^(n-1), capped at 5 min.
  assert.equal(backoffMs(0), 0);
  assert.equal(backoffMs(1, () => 0), 1000);
  assert.equal(backoffMs(1, () => 1), 2000);
  assert.equal(backoffMs(3, () => 1), 8000);
  assert.equal(backoffMs(30, () => 1), BACKOFF_MAX_MS);
  assert.ok(backoffMs(30, () => 0) >= BACKOFF_MAX_MS / 2);

  // A verdict on the sale parks it; anything else keeps it for a retry.
  assert.equal(classifySync({ status: 201 }), 'synced');
  assert.equal(classifySync({ status: 200 }), 'synced');
  for (const status of [401, 408, 429, 500, 502, 503]) assert.equal(classifySync({ status }), 'retry', String(status));
  assert.equal(classifySync({ network: true }), 'retry');
  assert.equal(classifySync({ status: 409, retryAfter: true }), 'retry'); // first attempt still running
  for (const status of [400, 403, 404, 409, 422]) assert.equal(classifySync({ status }), 'park', String(status));

  // Entries go oldest first and sending stops at the first one not yet due.
  const t0 = 1_000_000;
  const a = newEntry({ idempotency_key: 'a', lines: [] }, 'T', t0);
  const b = newEntry({ idempotency_key: 'b', lines: [] }, 'T', t0 + 1);
  const c = newEntry({ idempotency_key: 'c', lines: [] }, 'T', t0 + 2);
  assert.equal(a.payload.offline, true);
  assert.deepEqual(dueEntries([c, a, b], t0 + 5).map((e) => e.key), ['a', 'b', 'c']);
  const aLater = afterRetry(a, 'No connection to the server', t0 + 5, () => 1);
  assert.equal(aLater.attempts, 1);
  assert.equal(aLater.next_attempt_at, t0 + 5 + 2000);
  assert.equal(aLater.last_error, 'No connection to the server');
  assert.deepEqual(dueEntries([aLater, b, c], t0 + 10), [], 'a later sale never overtakes one backing off');
  assert.equal(nextDueIn([aLater, b, c], t0 + 10), 1995);
  assert.deepEqual(dueEntries([aLater, b, c], Infinity).map((e) => e.key), ['a', 'b', 'c'], 'back online: send everything now');
  assert.equal(nextDueIn([], t0), null);
});

test('local-first till: an offline sale keeps the price the till charged; the app shell is served for offline use', async () => {
  const U = { slug: `test-u-${run}`, email: `owner-u-${run}@example.test` };
  await signup(U);
  assert.equal((await call('/shifts/open', { token: U.token, method: 'POST', body: { register_id: U.register, opening_float_cents: 0 } })).status, 201);
  // The price goes up from 10.00 to 12.00 while a till is offline.
  await adminPool.query('UPDATE products SET price_cents = 1200 WHERE id = $1', [U.product]);
  const soldAt = new Date(Date.now() - 3_600_000).toISOString();
  const offline = await call('/sales', { token: U.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: U.register, offline: true, sold_at: soldAt,
    lines: [{ product_id: U.product, qty: 2, unit_price_cents: 1000 }], payments: [{ method: 'cash', amount_cents: 2200 }] } });
  assert.equal(offline.status, 201, JSON.stringify(offline.data));
  assert.equal(offline.data.lines[0].unit_price_cents, 1000);
  assert.equal(offline.data.total_cents, 2200, 'what the customer paid: 2 x 10.00 + 10% VAT');
  const kept = await withTenant(U.id, async (c) => (await c.query(
    "SELECT details FROM audit_log WHERE action = 'sale.offline_price_kept' AND entity_id = $1", [offline.data.id])).rows);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].details.lines[0].till_price_cents, 1000);
  assert.equal(kept[0].details.lines[0].current_price_cents, 1200);

  // Online, the server's price stands whatever the client sends.
  const online = await call('/sales', { token: U.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: U.register,
    lines: [{ product_id: U.product, qty: 1, unit_price_cents: 1 }], payments: [{ method: 'cash', amount_cents: 2000 }] } });
  assert.equal(online.status, 201, JSON.stringify(online.data));
  assert.equal(online.data.lines[0].unit_price_cents, 1200);
  // An offline sale at the current price records no conflict.
  const same = await call('/sales', { token: U.token, method: 'POST', body: {
    idempotency_key: crypto.randomUUID(), register_id: U.register, offline: true,
    lines: [{ product_id: U.product, qty: 1, unit_price_cents: 1200 }], payments: [{ method: 'cash', amount_cents: 2000 }] } });
  assert.equal(same.status, 201);
  assert.equal(await withTenant(U.id, async (c) => (await c.query(
    "SELECT 1 FROM audit_log WHERE action = 'sale.offline_price_kept' AND entity_id = $1", [same.data.id])).rowCount), 0);

  // The service worker carries the app shell's files and a version of their content.
  const sw = await fetch(`${base}/sw.js`);
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get('content-type'), /javascript/);
  assert.equal(sw.headers.get('cache-control'), 'no-cache');
  const body = await sw.text();
  const { urls, version } = shellManifest(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public'));
  assert.ok(body.includes(`const VERSION = ${JSON.stringify(version)}`));
  for (const u of ['/index.html', '/js/app.js', '/js/localStore.js', '/js/views/pos.js', '/shared/outbox.js', '/css/app.css']) {
    assert.ok(urls.includes(u), u);
    assert.ok(body.includes(JSON.stringify(u)), u);
  }
  assert.ok(!urls.some((u) => u.startsWith('/api/')));

  // The version changes with any file's content, so a release replaces the old shell.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-'));
  try {
    fs.mkdirSync(path.join(dir, 'js'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(dir, 'js', 'a.js'), 'export const a = 1;');
    const v1 = shellManifest(dir);
    assert.deepEqual(v1.urls, ['/index.html', '/js/a.js']);
    fs.writeFileSync(path.join(dir, 'js', 'a.js'), 'export const a = 2;');
    assert.notEqual(shellManifest(dir).version, v1.version);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- F2 database pools (docs/failure-analysis.md)

test('F2: every pool has a connect timeout, a statement timeout and an idle-in-transaction timeout', () => {
  for (const pool of [jobPool, appPool]) {
    assert.ok(pool.options.connectionTimeoutMillis > 0);
    assert.ok(pool.options.statement_timeout > 0);
    assert.ok(pool.options.idle_in_transaction_session_timeout > 0);
    assert.ok(pool.listenerCount('error') >= 1, 'an idle connection error must not crash the process');
  }
  assert.ok(isDatabaseBusy(new Error('timeout exceeded when trying to connect')));
  assert.ok(isDatabaseBusy(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })));
  assert.ok(!isDatabaseBusy(Object.assign(new Error('duplicate key'), { code: '23505' })));
});

test('F2: background jobs use their own pool, so a full job pool never blocks sign-in or checkout', async () => {
  // Every job connection is taken, as by webhook runs waiting on slow endpoints.
  const held = await runAsJob(() => Promise.all(Array.from({ length: config.db.pools.job }, () => adminPool.connect())));
  try {
    assert.equal(jobPool.totalCount, config.db.pools.job);
    const started = Date.now();
    const me = await call('/auth/me', { token: A.token });
    assert.equal(me.status, 200);
    const sale = await call('/sales', { token: A.token, method: 'POST', body: {
      idempotency_key: `f2-${run}`, register_id: A.register, idempotency_key: crypto.randomUUID(), lines: [{ product_id: A.product, qty: 1 }],
      payments: [{ method: 'cash', amount_cents: 2000 }] } });
    assert.ok([201, 409].includes(sale.status), JSON.stringify(sale.data)); // 409 only if no shift is open
    assert.ok(Date.now() - started < 3000, 'requests did not wait for the job pool');
    // A job, meanwhile, queues for the job pool rather than taking a request connection.
    const before = jobPool.waitingCount;
    const waiting = runJob('test', () => adminPool.query('SELECT 1'));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(jobPool.waitingCount, before + 1);
    held.pop().release();
    await waiting;
  } finally {
    for (const c of held) c.release();
  }
});

test('F2: when the request pool is full, a request gets 503 with Retry-After instead of hanging', async () => {
  const held = await Promise.all(Array.from({ length: config.db.pools.admin }, () => adminPool.connect()));
  try {
    const started = Date.now();
    const res = await fetch(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${A.token}` } });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '2');
    assert.ok(Date.now() - started < config.db.limits.request.connectionTimeoutMillis + 3000);
  } finally {
    for (const c of held) c.release();
  }
  assert.equal((await call('/auth/me', { token: A.token })).status, 200);
});

// ---------------------------------------------------------------- F1 webhook delivery (docs/failure-analysis.md)

test('F1: webhooks are sent with no database connection held, once each, and a slow receiver cannot hog a run', async () => {
  process.env.WEBHOOK_ALLOW_PRIVATE = '1';
  const hits = [];
  // A receiver that takes 1.5 s to answer, like an overloaded customer system.
  const receiver = http.createServer((req, res) => {
    req.resume();
    hits.push(req.headers['x-tillcloud-delivery']);
    setTimeout(() => res.writeHead(200).end('ok'), 1500);
  }).listen(0);
  await new Promise((r) => receiver.once('listening', r));
  const ep = await call('/webhook-endpoints', { token: A.token, method: 'POST', body: {
    url: `http://127.0.0.1:${receiver.address().port}/slow`, events: ['sale.created'] } });
  assert.equal(ep.status, 201, JSON.stringify(ep.data));
  try {
    const ids = (await adminPool.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload)
       SELECT $1, $2, gen_random_uuid(), 'ping', '{}'::jsonb FROM generate_series(1, 8) RETURNING id`, [A.id, ep.data.id])).rows.map((r) => r.id);
    const mine = () => adminPool.query('SELECT id, status, lease_until FROM webhook_deliveries WHERE endpoint_id = $1', [ep.data.id]);
    // Sends whatever is still waiting, including any the app server's own job put off.
    const sendRest = async () => {
      const left = (await adminPool.query(
        `UPDATE webhook_deliveries SET next_attempt_at = now() WHERE endpoint_id = $1 AND status = 'pending'
            AND (lease_until IS NULL OR lease_until < now()) RETURNING id`, [ep.data.id])).rows;
      await Promise.all(left.map(({ id }) => deliverDue({ deliveryId: id })));
    };

    const first = runJob('test webhooks', () => deliverDue());
    await new Promise((r) => setTimeout(r, 500));
    // While waiting on the receiver, the run holds no connection, so no locks either.
    assert.equal(jobPool.totalCount - jobPool.idleCount, 0, 'no job connection is checked out during the send');
    await first;
    // (The app server under test may run its own webhook job meanwhile; it can only take fewer, never more.)
    assert.ok(hits.length >= 1 && hits.length <= 5, 'at most 5 deliveries per endpoint in one run');

    // Two runs at once (overlapping ticks, or both colours in a release) never send one twice.
    ids.push(...(await adminPool.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload)
       SELECT $1, $2, gen_random_uuid(), 'ping', '{}'::jsonb FROM generate_series(1, 3) RETURNING id`, [A.id, ep.data.id])).rows.map((r) => r.id));
    // (Both may pick the same candidates; the loser skips them, and anything left waits for the next tick.)
    await Promise.all([runJob('a', () => deliverDue()), runJob('b', () => deliverDue())]);
    assert.equal(new Set(hits).size, hits.length, 'none sent twice');
    await sendRest();
    assert.equal(hits.length, ids.length);
    let rows = (await mine()).rows;
    assert.ok(rows.every((r) => r.status === 'succeeded' && r.lease_until === null));

    // An instance that stopped mid-send leaves a lease; it is picked up again once it runs out.
    const stuck = (await adminPool.query(
      `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload)
       VALUES ($1, $2, gen_random_uuid(), 'ping', '{}'::jsonb) RETURNING id`, [A.id, ep.data.id])).rows[0].id;
    ids.push(stuck);
    await adminPool.query(`UPDATE webhook_deliveries SET lease_until = now() + make_interval(secs => $2) WHERE id = $1`, [stuck, LEASE_SECONDS]);
    await deliverDue({ deliveryId: stuck });
    assert.equal(hits.filter((h) => h === stuck).length, 0, 'a live lease is respected');
    await adminPool.query(`UPDATE webhook_deliveries SET lease_until = now() - interval '1 second' WHERE id = $1`, [stuck]);
    await deliverDue({ deliveryId: stuck });
    assert.equal(hits.filter((h) => h === stuck).length, 1, 'an expired lease is taken over');

    await sendRest();
    rows = (await mine()).rows;
    assert.equal(rows.filter((r) => r.status === 'succeeded').length, ids.length);
    assert.equal(hits.length, ids.length, 'each delivery reached the receiver exactly once');
  } finally {
    await call(`/webhook-endpoints/${ep.data.id}`, { token: A.token, method: 'DELETE' });
    receiver.close();
  }
});

// ---------------------------------------------------------------- F3 till falls back to its outbox (docs/failure-analysis.md)

test('F3: the till keeps a sale on the device when the server is unreachable, busy or failing, not when it refuses it', () => {
  for (const r of [{ network: true }, { status: 500 }, { status: 502 }, { status: 503 }, { status: 504 }, { status: 429 }, { status: 408 },
    { status: 409, retryAfter: true }]) {
    assert.equal(queueAfterOnlineFailure(r), true, JSON.stringify(r));
  }
  for (const r of [{ status: 400 }, { status: 401 }, { status: 402 }, { status: 403 }, { status: 404 }, { status: 409 }, { status: 422 }]) {
    assert.equal(queueAfterOnlineFailure(r), false, JSON.stringify(r));
  }
});

test('F3: a sale queued after the server already recorded it syncs to that sale; a terminal card in it is linked, not captured again', async () => {
  const V = { slug: `test-v-${run}`, email: `owner-v-${run}@example.test` };
  await signup(V);
  const api = (path, method = 'GET', body) => call(path, { token: V.token, method, body });
  cardGateway.webhookUrl = `${base}/api/card-webhooks/stripe`;
  assert.equal((await api('/shifts/open', 'POST', { register_id: V.register, opening_float_cents: 0 })).status, 201);
  const count = async (sql) => (await adminPool.query(sql, [V.id])).rows[0].n;

  // The online attempt was recorded, but its answer was lost or late (timeout, 502 from the proxy).
  const key = crypto.randomUUID();
  const online = { register_id: V.register, idempotency_key: key, lines: [{ product_id: V.product, qty: 1 }],
    payments: [{ method: 'cash', amount_cents: 1100 }] };
  assert.equal((await api('/sales', 'POST', online)).status, 201);
  // The till queued its own copy (offline, with the price it charged); the sync gets the same sale back.
  const queued = await api('/sales', 'POST', { ...online, offline: true, lines: [{ product_id: V.product, qty: 1, unit_price_cents: 1000 }] });
  assert.equal(queued.status, 200, JSON.stringify(queued.data));
  assert.equal(queued.data.replayed, true);
  assert.equal(await count('SELECT count(*)::int AS n FROM sales WHERE tenant_id = $1'), 1);

  // A card the terminal approved, in a sale queued because the server did not answer.
  assert.equal((await api('/card-payments/terminals', 'POST', { register_id: V.register, registration_code: 'sepia-cerulean-aqua' })).status, 201);
  const pi = await api('/card-payments/intents', 'POST', { register_id: V.register, amount_cents: 1100 });
  assert.equal((await api(`/card-payments/intents/${pi.data.id}/simulate`, 'POST', { outcome: 'approve' })).data.status, 'succeeded');
  const synced = await api('/sales', 'POST', { register_id: V.register, idempotency_key: crypto.randomUUID(), offline: true,
    lines: [{ product_id: V.product, qty: 1, unit_price_cents: 1000 }],
    payments: [{ method: 'card', amount_cents: 1100, intent_id: pi.data.id, reference: 'VISA •••• 4242' }] });
  assert.equal(synced.status, 201, JSON.stringify(synced.data));
  const card = synced.data.payments.find((p) => p.method === 'card');
  assert.match(card.reference, /^pi_/, 'paid by the approved intent');
  assert.equal((await api(`/card-payments/intents/${pi.data.id}`)).data.sale_id, synced.data.id);
  assert.equal(await count("SELECT count(*)::int AS n FROM payments WHERE tenant_id = $1 AND capture_status = 'pending'"), 0,
    'nothing left to capture a second time');
});

// ---------------------------------------------------------------- F4 background job runner (docs/failure-analysis.md)

test('F4: a job never overlaps itself, and a singleton job runs on one instance at a time', async () => {
  const name = `test-job-${run}`;
  const lease = () => adminPool.query('SELECT * FROM job_leases WHERE name = $1', [name]).then((r) => r.rows[0]);
  try {
    // A run still going: the next tick is skipped, not stacked.
    let calls = 0;
    let finish;
    const slow = () => { calls++; return new Promise((r) => { finish = r; }); };
    const first = runJob(name, slow);
    assert.equal(await runJob(name, slow), undefined);
    assert.equal(calls, 1);
    assert.equal(jobStats.get(name).skippedRunning, 1);
    finish('done');
    assert.equal(await first, 'done');

    // Another instance (the other colour in a release) holds the lease: this one skips.
    await adminPool.query(
      `INSERT INTO job_leases (name, holder, lease_until) VALUES ($1, 'other-instance', now() + interval '1 minute')`, [name]);
    assert.equal(await runJob(name, async () => 'ran', { singleton: true }), undefined);
    assert.equal(jobStats.get(name).skippedElsewhere, 1);
    // That instance stopped without releasing it: once the lease lapses, this one takes over.
    await adminPool.query("UPDATE job_leases SET lease_until = now() - interval '1 second' WHERE name = $1", [name]);
    assert.equal(await runJob(name, async () => {
      const l = await lease();
      assert.equal(l.holder, jobHolder);
      assert.ok(new Date(l.lease_until) > new Date());
      return 'ran';
    }, { singleton: true }), 'ran');
    let l = await lease();
    assert.ok(new Date(l.lease_until) <= new Date(), 'released at the end');
    assert.ok(l.finished_at);

    // A long run keeps its lease renewed, so no other instance starts it meanwhile.
    assert.equal(await runJob(name, async () => {
      await new Promise((r) => setTimeout(r, 1300));
      assert.ok(new Date((await lease()).lease_until) > new Date(), 'renewed while running');
      return 'ok';
    }, { singleton: true, leaseMs: 600 }), 'ok');

    // A failure is logged and recorded on the lease, never thrown at the timer.
    assert.equal(await runJob(name, async () => { throw new Error('boom'); }, { singleton: true }), undefined);
    l = await lease();
    assert.equal(l.last_error, 'boom');
    assert.ok(new Date(l.lease_until) <= new Date());

    // The application role cannot see or change job leases.
    await assert.rejects(withTenant(A.id, (c) => c.query('SELECT * FROM job_leases')), /permission denied/);

    // every() schedules on a timer; stopJobs() stops it.
    let ticks = 0;
    every(`${name}-timer`, 50, async () => { ticks++; }, { singleton: false });
    await new Promise((r) => setTimeout(r, 180));
    stopJobs();
    const after = ticks;
    assert.ok(after >= 2, `ticked ${after} times`);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ticks, after);
  } finally {
    await adminPool.query('DELETE FROM job_leases WHERE name = $1', [name]);
  }
});

// ---------------------------------------------------------------- F5 card capture and momo reconciliation (docs/failure-analysis.md)

test('F5: an offline card is captured once, even when the result of the first capture was lost', async () => {
  await adminPool.query('UPDATE tenants SET offline_card_limit_cents = 5000 WHERE id = $1', [A.id]);
  const offlineCard = async () => {
    acquirer.down = true; // so the sale syncs with its card still to capture
    try {
      const r = await call('/sales', { token: A.token, method: 'POST', body: { idempotency_key: crypto.randomUUID(), register_id: A.register,
        offline: true, sold_at: new Date().toISOString(), lines: [{ product_id: A.product, qty: 1 }],
        payments: [{ method: 'card', amount_cents: 1100, reference: 'VISA •••• 4242', offline_card: true }] } });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.payments[0].capture_status, 'pending');
      return r.data;
    } finally {
      acquirer.down = false;
    }
  };
  const payment = async (saleId) => (await adminPool.query('SELECT * FROM payments WHERE sale_id = $1', [saleId])).rows[0];

  // The acquirer charged the card, but its answer never came back (timeout, lost connection, instance stopped).
  const sale = await offlineCard();
  const real = acquirer.capture;
  acquirer.capture = async function (args) { await real.call(this, args); throw new Error('Connection reset'); };
  const before = acquirer.charged;
  try {
    assert.equal((await capturePending({ saleId: sale.id })).waiting, 1);
  } finally {
    acquirer.capture = real;
  }
  assert.equal(acquirer.charged, before + 1);
  let p = await payment(sale.id);
  assert.equal(p.capture_status, 'pending');
  assert.equal(p.capture_lease_until, null);
  // The retry sends the same idempotency key: the acquirer returns the first capture, no second charge.
  assert.equal((await capturePending({ saleId: sale.id })).captured, 1);
  assert.equal(acquirer.charged, before + 1, 'charged once');
  p = await payment(sale.id);
  assert.equal(p.capture_status, 'captured');
  assert.equal(p.reference, acquirer.captures.get(captureKey(p.id)).reference);

  // A capture in progress elsewhere (a live lease) is left alone; once the lease lapses, it is retried.
  const other = await offlineCard();
  const id = (await payment(other.id)).id;
  await adminPool.query('UPDATE payments SET capture_lease_until = now() + make_interval(secs => $2) WHERE id = $1', [id, CAPTURE_LEASE_SECONDS]);
  assert.equal((await capturePending({ saleId: other.id })).captured, 0);
  await adminPool.query("UPDATE payments SET capture_lease_until = now() - interval '1 second' WHERE id = $1", [id]);
  assert.equal((await capturePending({ saleId: other.id })).captured, 1);

  // While the acquirer is being called, no transaction is open.
  const third = await offlineCard();
  let openTx = null;
  acquirer.capture = async function (args) {
    // Another session can lock the payment row at once: nothing holds it.
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT id FROM payments WHERE sale_id = $1 FOR UPDATE NOWAIT', [third.id]);
      openTx = 0;
    } catch (err) {
      openTx = err.code;
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
    return real.call(this, args);
  };
  try {
    assert.equal((await capturePending({ saleId: third.id })).captured, 1);
  } finally {
    acquirer.capture = real;
  }
  assert.equal(openTx, 0, 'no lock on payments is held during the call');
});

test('F5: mobile money reconciliation asks the provider outside any transaction, and one failed lookup does not stop the rest', async () => {
  const insert = (ref) => adminPool.query(
    `INSERT INTO momo_requests (tenant_id, store_id, register_id, provider, provider_ref, phone, amount_cents, currency, status, created_at)
     VALUES ($1, $2, $3, 'mock_momo', $4, '+233200000001', 500, 'USD', 'pending', now() - interval '2 minutes') RETURNING id`,
    [A.id, A.store, A.register, ref]).then((r) => r.rows[0].id);
  const broken = `f5-broken-${run}`;
  const fine = `f5-fine-${run}`;
  await insert(broken);
  const fineId = await insert(fine);
  const real = momoProvider.getStatus;
  momoProvider.getStatus = async (ref) => {
    if (ref === broken) throw new Error('Provider timed out');
    if (ref === fine) {
      const busy = (await adminPool.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'idle in transaction' AND query ILIKE '%momo_requests%' AND pid <> pg_backend_pid()")).rows[0].n;
      assert.equal(busy, 0, 'no transaction is left open on momo_requests while the provider is asked');
      return { status: 'successful' };
    }
    return real.call(momoProvider, ref);
  };
  try {
    assert.ok(await reconcilePending() >= 1);
  } finally {
    momoProvider.getStatus = real;
  }
  assert.equal((await adminPool.query('SELECT status FROM momo_requests WHERE id = $1', [fineId])).rows[0].status, 'successful');
  assert.equal((await adminPool.query('SELECT status FROM momo_requests WHERE provider_ref = $1', [broken])).rows[0].status, 'pending');
});

// ---------------------------------------------------------------- F6 receipt counter and billing locks (docs/failure-analysis.md)

test('F6: checkout does not wait on the business row, and receipt numbers stay one sequence', async () => {
  const sell = () => call('/sales', { token: A.token, method: 'POST', body: { idempotency_key: crypto.randomUUID(), register_id: A.register,
    lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'cash', amount_cents: 2000 }] } });
  const seq = async () => (await adminPool.query('SELECT seq FROM receipt_counters WHERE tenant_id = $1', [A.id])).rows[0].seq;

  // A plan change or renewal holds the business's row while it waits on the payment provider
  // (changePlan and renewSubscriptions lock it FOR NO KEY UPDATE).
  const holder = await adminPool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT * FROM tenants WHERE id = $1 FOR NO KEY UPDATE', [A.id]);
    const started = Date.now();
    const r = await sell();
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.ok(Date.now() - started < 3000, 'the sale did not wait for the row');
    assert.equal(r.data.receipt_no, `R${String(await seq()).padStart(6, '0')}`);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }

  // The previous release, still running during a blue/green switch, numbers from the same counter.
  const before = await seq();
  const old = await withTenant(A.id, async (c) => (await c.query('UPDATE tenants SET receipt_seq = receipt_seq + 1 RETURNING receipt_seq')).rows[0].receipt_seq);
  assert.equal(old, before + 1);
  const next = await sell();
  assert.equal(next.data.receipt_no, `R${String(before + 2).padStart(6, '0')}`);
  // The counter row is the business's own.
  assert.equal(await withTenant(B.id, async (c) => (await c.query('SELECT count(*)::int AS n FROM receipt_counters WHERE tenant_id = $1', [A.id])).rows[0].n), 0);
});

test('F6: a renewal whose transaction failed after the charge is not charged again', async () => {
  await adminPool.query(
    "UPDATE tenants SET subscription_status = 'active', cancel_at_period_end = false, account_credit_cents = 0, current_period_end = now() - interval '1 minute' WHERE id = $1",
    [A.id]);
  const periodEnd = (await adminPool.query('SELECT current_period_end FROM tenants WHERE id = $1', [A.id])).rows[0].current_period_end;
  const key = `renewal:${A.id}:${new Date(periodEnd).toISOString()}`;
  const charges = async () => (await adminPool.query('SELECT reference FROM gateway_charges WHERE idempotency_key = $1', [key])).rows;

  // The provider charges the card, then our transaction fails before it commits.
  const real = gateway.charge;
  gateway.charge = async (...args) => { const r = await real(...args); if (args[1]?.tenantId === A.id) throw new Error('connection lost'); return r; };
  try {
    await renewSubscriptions();
  } finally {
    gateway.charge = real;
  }
  assert.equal((await charges()).length, 1);
  assert.ok(new Date((await adminPool.query('SELECT current_period_end FROM tenants WHERE id = $1', [A.id])).rows[0].current_period_end) < new Date(),
    'nothing was recorded, so the business is still due');

  // The next run gets the same charge back, and records it.
  await renewSubscriptions();
  const [charge] = await charges();
  assert.equal((await charges()).length, 1, 'charged once');
  const inv = (await adminPool.query(
    "SELECT * FROM subscription_invoices WHERE tenant_id = $1 AND kind = 'renewal' ORDER BY created_at DESC LIMIT 1", [A.id])).rows[0];
  assert.equal(inv.status, 'paid');
  assert.equal(inv.reference, charge.reference);
  assert.ok(new Date((await adminPool.query('SELECT current_period_end FROM tenants WHERE id = $1', [A.id])).rows[0].current_period_end) > new Date());
});

// ---------------------------------------------------------------- F7 offline sales after a lapse (docs/failure-analysis.md)

test('F7: an offline sale rung up before the trial or subscription lapsed is recorded; later ones are refused', async () => {
  const W = { slug: `test-w-${run}`, email: `owner-w-${run}@example.test` };
  await signup(W);
  const api = (path, method = 'GET', body) => call(path, { token: W.token, method, body });
  assert.equal((await api('/shifts/open', 'POST', { register_id: W.register, opening_float_cents: 0 })).status, 201);
  const sale = (extra = {}) => ({ register_id: W.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: W.product, qty: 1 }], payments: [{ method: 'cash', amount_cents: 1100 }], ...extra });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

  // Recorded while the trial was running; its answer was lost, so the till sends it again later.
  const early = sale();
  assert.equal((await api('/sales', 'POST', early)).status, 201);
  await adminPool.query("UPDATE tenants SET subscription_status = 'trialing', trial_ends_at = now() - interval '1 hour' WHERE id = $1", [W.id]);

  assert.equal((await api('/sales', 'POST', sale())).status, 402, 'no new sales once the trial ended');
  const replay = await api('/sales', 'POST', early);
  assert.equal(replay.status, 200, 'a sale already recorded is still answered');
  assert.equal(replay.data.replayed, true);

  // Rung up offline two hours ago, before the trial ended: recorded, and audited.
  const before = await api('/sales', 'POST', sale({ offline: true, sold_at: ago(120) }));
  assert.equal(before.status, 201, JSON.stringify(before.data));
  const entry = (await adminPool.query("SELECT details FROM audit_log WHERE action = 'sale.offline_before_lapse' AND entity_id = $1", [before.data.id])).rows[0];
  assert.ok(entry);
  assert.equal(entry.details.subscription_status, 'trialing');
  // Rung up offline after it ended, or with no time at all: refused as before.
  assert.equal((await api('/sales', 'POST', sale({ offline: true, sold_at: ago(10) }))).status, 402);
  assert.equal((await api('/sales', 'POST', sale({ offline: true }))).status, 402);

  // A subscription that ended at the close of its period works the same way.
  await adminPool.query(
    "UPDATE tenants SET subscription_status = 'canceled', canceled_at = NULL, current_period_end = now() - interval '1 hour' WHERE id = $1", [W.id]);
  assert.equal((await api('/sales', 'POST', sale({ offline: true, sold_at: ago(90) }))).status, 201);
  assert.equal((await api('/sales', 'POST', sale({ offline: true, sold_at: ago(30) }))).status, 402);
});

// ---------------------------------------------------------------- F8 late offline sales (docs/failure-analysis.md)

test('F8: an offline sale synced after its shift was closed joins that shift, and the drawer count accounts for it', async () => {
  const X = { slug: `test-x-${run}`, email: `owner-x-${run}@example.test` };
  await signup(X);
  const api = (path, method = 'GET', body) => call(path, { token: X.token, method, body });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const offline = (soldAt) => api('/sales', 'POST', { register_id: X.register, idempotency_key: crypto.randomUUID(), offline: true,
    sold_at: soldAt, lines: [{ product_id: X.product, qty: 1, unit_price_cents: 1000 }], payments: [{ method: 'cash', amount_cents: 1100 }] });

  // The shift ran from two hours ago; the till sold offline an hour ago; a manager closed the drawer,
  // counting the float plus that sale's cash, before the sale synced.
  const shift = (await api('/shifts/open', 'POST', { register_id: X.register, opening_float_cents: 5000 })).data;
  await adminPool.query("UPDATE shifts SET opened_at = now() - interval '2 hours' WHERE id = $1", [shift.id]);
  const closed = await api(`/shifts/${shift.id}/close`, 'POST', { counted_cash_cents: 6100 });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(closed.data.variance_cents, 1100, 'looked 11.00 over at close');

  // No shift is open now, and the sale still syncs: to the shift it was rung up in.
  const late = await offline(ago(60));
  assert.equal(late.status, 201, JSON.stringify(late.data));
  assert.equal(late.data.shift_id, shift.id);
  assert.ok((await adminPool.query("SELECT 1 FROM audit_log WHERE action = 'sale.late_offline' AND entity_id = $1", [late.data.id])).rowCount);
  const summary = (await api(`/shifts/${shift.id}`)).data;
  assert.equal(summary.late_offline_sales_count, 1);
  assert.equal(summary.late_offline_cash_cents, 1100);
  assert.equal(summary.variance_with_late_cents, 0, 'the drawer balances once the late sale is counted');

  // A sale from before any shift is still refused and set aside for a manager.
  assert.equal((await offline(ago(180))).status, 409);
  // With a new shift open, a late sale from the earlier shift still goes to the earlier one.
  const next = (await api('/shifts/open', 'POST', { register_id: X.register, opening_float_cents: 0 })).data;
  assert.equal((await offline(ago(90))).data.shift_id, shift.id);
  const now = await offline(new Date().toISOString());
  assert.equal(now.data.shift_id, next.id);
});

// ---------------------------------------------------------------- F9 lock order and retries (docs/failure-analysis.md)

test('F9: stock is always changed in the order PostgreSQL sorts product ids', async () => {
  const { byProductId } = await import('../src/inventory.js');
  const ids = (await adminPool.query('SELECT gen_random_uuid()::text AS id FROM generate_series(1, 200)')).rows.map((r) => r.id);
  const pg = (await adminPool.query('SELECT unnest($1::uuid[])::text AS id ORDER BY 1', [ids])).rows.map((r) => r.id);
  assert.deepEqual([...ids].sort(byProductId), pg);
  assert.deepEqual([...ids].map((i) => i.toUpperCase()).sort(byProductId).map((i) => i.toLowerCase()), pg);
});

test('F9: a deadlock victim is run again when asked, and the same sale sent twice at once is one sale', async () => {
  let tries = 0;
  const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
  const out = await withTenant(A.id, async () => { if (++tries === 1) throw deadlock(); return 'ok'; }, { retries: 2 });
  assert.equal(out, 'ok');
  assert.equal(tries, 2);
  tries = 0;
  await assert.rejects(withTenant(A.id, async () => { tries++; throw deadlock(); }), /deadlock/);
  assert.equal(tries, 1, 'not retried unless asked');

  // Two tabs (or a retry racing the first attempt) send one sale at the same moment.
  const body = { register_id: A.register, idempotency_key: crypto.randomUUID(), lines: [{ product_id: A.product, qty: 1 }],
    payments: [{ method: 'cash', amount_cents: 2000 }] };
  const results = await Promise.all(Array.from({ length: 4 }, () => call('/sales', { token: A.token, method: 'POST', body })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 201], JSON.stringify(results.map((r) => r.data?.error)));
  assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
  assert.equal((await adminPool.query('SELECT count(*)::int AS n FROM sales WHERE idempotency_key = $1', [body.idempotency_key])).rows[0].n, 1);
});

// ---------------------------------------------------------------- F10 orphan card refunds (docs/failure-analysis.md)

test('F10: an unused card payment is claimed before it is refunded: never refunded under a sale, never twice', async () => {
  const Y = { slug: `test-y-${run}`, email: `owner-y-${run}@example.test` };
  await signup(Y);
  const api = (path, method = 'GET', body) => call(path, { token: Y.token, method, body });
  cardGateway.webhookUrl = `${base}/api/card-webhooks/stripe`;
  cardGateway.down = false;
  assert.equal((await api('/shifts/open', 'POST', { register_id: Y.register, opening_float_cents: 0 })).status, 201);
  assert.equal((await api('/card-payments/terminals', 'POST', { register_id: Y.register, registration_code: 'sepia-cerulean-aqua' })).status, 201);
  const approved = async () => {
    const pi = (await api('/card-payments/intents', 'POST', { register_id: Y.register, amount_cents: 1100 })).data;
    assert.equal((await api(`/card-payments/intents/${pi.id}/simulate`, 'POST', { outcome: 'approve' })).data.status, 'succeeded');
    // Left unused for over half an hour.
    await adminPool.query("UPDATE card_payment_intents SET updated_at = now() - interval '31 minutes' WHERE id = $1", [pi.id]);
    return (await adminPool.query('SELECT * FROM card_payment_intents WHERE id = $1', [pi.id])).rows[0];
  };
  const refundsOf = (intent) => cardGateway.refunds.filter((r) => r.payment_intent === intent.gateway_ref).length;
  const status = async (intent) => (await adminPool.query('SELECT status FROM card_payment_intents WHERE id = $1', [intent.id])).rows[0].status;
  const sell = (intent) => api('/sales', 'POST', { register_id: Y.register, idempotency_key: crypto.randomUUID(),
    lines: [{ product_id: Y.product, qty: 1 }], payments: [{ method: 'card', amount_cents: 1100, intent_id: intent.id }] });

  // A sale is using the payment at the very moment the job runs: the job leaves it alone.
  const busy = await approved();
  const c = await adminPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT * FROM card_payment_intents WHERE id = $1 FOR UPDATE', [busy.id]);
    await refundOrphans();
    assert.equal(refundsOf(busy), 0);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  assert.equal(await status(busy), 'succeeded');
  assert.equal((await sell(busy)).status, 201, 'the sale goes through, and the customer keeps paying once');

  // Claimed and refunded: a sale can no longer use it.
  const orphan = await approved();
  await Promise.all([refundOrphans(), refundOrphans()]);
  assert.equal(refundsOf(orphan), 1, 'two runs at once refund once');
  assert.equal(await status(orphan), 'refunded');
  const late = await sell(orphan);
  assert.equal(late.status, 402);
  assert.match(late.data.error, /refunded/);

  // The gateway refunded but its answer was lost: the claim stays, and the retry uses the same key.
  const lost = await approved();
  const real = cardGateway.refund;
  cardGateway.refund = async function (...args) { await real.apply(this, args); throw new Error('Connection reset'); };
  try {
    await refundOrphans();
  } finally {
    cardGateway.refund = real;
  }
  assert.equal(await status(lost), 'refunding', 'not handed back to a sale');
  assert.equal((await sell(lost)).status, 402);
  await refundOrphans();
  assert.equal(await status(lost), 'refunding', 'a recent claim is not taken over yet');
  await adminPool.query("UPDATE card_payment_intents SET updated_at = now() - interval '3 minutes' WHERE id = $1", [lost.id]);
  await refundOrphans();
  assert.equal(await status(lost), 'refunded');
  assert.equal(refundsOf(lost), 1, 'refunded once');
  assert.ok(cardGateway.refunds.some((r) => r.idempotency_key === refundKey(lost.id)));
});

// ---------------------------------------------------------------- F11 till clocks (docs/failure-analysis.md)

test('F11: a sale time the server overrides is kept and audited, and a drifting till clock is flagged', async () => {
  const offline = (soldAt) => call('/sales', { token: A.token, method: 'POST', body: { register_id: A.register, idempotency_key: crypto.randomUUID(),
    offline: true, sold_at: soldAt, lines: [{ product_id: A.product, qty: 1, unit_price_cents: 1000 }], payments: [{ method: 'cash', amount_cents: 2000 }] } });
  const row = async (id) => (await adminPool.query('SELECT sold_at, till_sold_at FROM sales WHERE id = $1', [id])).rows[0];
  const adjusted = async (id) => (await adminPool.query("SELECT details FROM audit_log WHERE action = 'sale.sold_at_adjusted' AND entity_id = $1", [id])).rows[0];

  // A till whose clock runs 10 minutes fast: the server's time is used, the till's is kept.
  const fast = new Date(Date.now() + 10 * 60_000);
  const s1 = await offline(fast.toISOString());
  assert.equal(s1.status, 201, JSON.stringify(s1.data));
  let r = await row(s1.data.id);
  assert.equal(new Date(r.till_sold_at).getTime(), fast.getTime());
  assert.ok(Math.abs(new Date(r.sold_at) - Date.now()) < 60_000);
  assert.equal((await adjusted(s1.data.id)).details.till_sold_at, fast.toISOString());

  // A believable time is used as is, with nothing to audit.
  const hourAgo = new Date(Date.now() - 3_600_000);
  const s2 = await offline(hourAgo.toISOString());
  r = await row(s2.data.id);
  assert.equal(new Date(r.sold_at).getTime(), hourAgo.getTime());
  assert.equal(new Date(r.till_sold_at).getTime(), hourAgo.getTime());
  assert.equal(await adjusted(s2.data.id), undefined);

  // The heartbeat measures the till's clock; the Registers page flags one 6 minutes slow.
  const beat = (body) => fetch(`${base}/api/registers/${A.register}/heartbeat`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${A.token}` }, body: JSON.stringify(body) });
  assert.equal((await beat({ queued_sales: 0, client_time: new Date(Date.now() - 6 * 60_000).toISOString() })).status, 204);
  let reg = (await call('/registers/status', { token: A.token })).data.registers.find((x) => x.id === A.register);
  assert.ok(Math.abs(reg.clock_offset_ms - 360_000) < 5_000, String(reg.clock_offset_ms));
  assert.equal(reg.clock_drift, true);
  // A beat without a time (an older app) keeps the last measurement; a good clock clears the flag.
  assert.equal((await beat({ queued_sales: 0 })).status, 204);
  assert.equal((await call('/registers/status', { token: A.token })).data.registers.find((x) => x.id === A.register).clock_drift, true);
  assert.equal((await beat({ queued_sales: 0, client_time: new Date().toISOString() })).status, 204);
  reg = (await call('/registers/status', { token: A.token })).data.registers.find((x) => x.id === A.register);
  assert.equal(reg.clock_drift, false);
});

// ---------------------------------------------------------------- F12 sales stuck on a till (docs/failure-analysis.md)

test('F12: a till online with offline sales waiting over an hour alerts managers once, and clears when they sync', async () => {
  const { checkStuckQueues } = await import('../src/routes/registers.js');
  const beat = (queued) => fetch(`${base}/api/registers/${A.register}/heartbeat`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${A.token}` },
    body: JSON.stringify({ queued_sales: queued, client_time: new Date().toISOString() }) });
  const reg = async () => (await call('/registers/status', { token: A.token })).data.registers.find((x) => x.id === A.register);

  assert.equal((await beat(3)).status, 204);
  let r = await reg();
  assert.ok(r.queued_since);
  assert.equal(r.queue_stuck, false);
  const since = r.queued_since;
  assert.equal((await beat(2)).status, 204);
  assert.equal((await reg()).queued_since, since, 'still waiting since the first one');
  assert.equal(await checkStuckQueues(), 0, 'not yet an hour');

  // An hour later the till is still online, and the sales have not gone.
  await adminPool.query("UPDATE registers SET queued_since = now() - interval '61 minutes' WHERE id = $1", [A.register]);
  const mails = outbox.length;
  assert.ok(await checkStuckQueues() >= 1);
  assert.ok(outbox.slice(mails).some((m) => m.to === A.email && /not syncing/.test(m.subject)));
  assert.ok((await adminPool.query("SELECT 1 FROM audit_log WHERE action = 'register.queue_stuck' AND entity_id = $1", [A.register])).rowCount);
  assert.equal((await reg()).queue_stuck, true);
  const again = outbox.length;
  await checkStuckQueues();
  assert.ok(!outbox.slice(again).some((m) => m.to === A.email), 'emailed once');

  // A till that has gone silent is the silent-register alert's job, not this one.
  await adminPool.query("UPDATE registers SET queue_alerted_at = NULL, last_seen_at = now() - interval '20 minutes' WHERE id = $1", [A.register]);
  const silentMails = outbox.length;
  await checkStuckQueues();
  assert.ok(!outbox.slice(silentMails).some((m) => m.to === A.email && /not syncing/.test(m.subject)));

  // The sales sync: the queue empties, the alert resets and is logged.
  assert.equal((await beat(0)).status, 204);
  r = await reg();
  assert.equal(r.queued_since, null);
  assert.equal((await adminPool.query('SELECT queue_alerted_at FROM registers WHERE id = $1', [A.register])).rows[0].queue_alerted_at, null);
});

test('US-802: reports filter by register and download as PDF', async () => {
  const get = (q) => call(`/reports/sales?group=day${q}`, { token: A.token });
  const all = await get('');
  const mine = await get(`&register_id=${A.register}`);
  const none = await get(`&register_id=${B.register}`);
  assert.equal(mine.status, 200, JSON.stringify(mine.data));
  assert.ok(all.data.length >= mine.data.length);
  assert.deepEqual(none.data, [], 'another register has none of these sales');
  assert.equal((await call(`/reports/tax?register_id=${B.register}`, { token: A.token })).data.length, 0);
  for (const path of ['/reports/sales?group=product&format=pdf', '/reports/tax?format=pdf']) {
    const res = await fetch(`${base}/api${path}`, { headers: { Authorization: `Bearer ${A.token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  }
});

test('US-1201: the audit log is searchable by person, action, record, text and date', async () => {
  const find = async (q, t = A) => (await call(`/audit?${q}`, { token: t.token })).data;
  const [first] = await find('limit=1');
  assert.ok(first, 'there is something to find');
  assert.ok((await find(`actor=${encodeURIComponent(first.actor_name.slice(0, 3))}`)).length);
  assert.ok((await find(`action=${encodeURIComponent(first.action)}`)).every((r) => r.action.startsWith(first.action)));
  assert.ok((await find(`q=${encodeURIComponent(first.action)}`)).length);
  assert.deepEqual(await find('q=%25'), await find('q=%25'));
  assert.deepEqual(await find('q=no-such-thing-anywhere'), []);
  assert.deepEqual(await find('actor=_%25_'), [], 'wildcards are taken literally');
  assert.deepEqual(await find('to=2000-01-01'), []);
  assert.ok((await find('from=2000-01-01')).length);
  if (first.entity_id) assert.ok((await find(`entity_id=${first.entity_id}`)).every((r) => r.entity_id === first.entity_id));
});

test('US-1301: the console finds a business by name or email and shows its last sign-in and sync', async () => {
  const email = `console-admin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Console Admin', true, now())`, [email, await bcrypt.hash('admin-pass-1', 4)]);
  const token = (await call('/auth/login', { method: 'POST', body: { email, password: 'admin-pass-1' } })).data.token;
  const search = async (q) => (await call(`/platform/tenants?q=${encodeURIComponent(q)}`, { token })).data.tenants;
  assert.deepEqual((await search(A.email)).map((t) => t.id), [A.id]);
  assert.deepEqual((await search(B.slug.toUpperCase())).map((t) => t.id), [B.id]);
  assert.deepEqual(await search('%_nothing'), []);
  const [a] = await search(A.slug);
  assert.ok(a.last_login_at, 'last sign-in');
  assert.ok('last_sync_at' in a && 'queued_sales' in a);
});

test('US-104: a logo and locale are kept, bad ones refused, and support can override a locked currency', async () => {
  const me = (await call('/auth/me', { token: A.token })).data.tenant;
  const body = { name: me.name, currency: me.currency, timezone: me.timezone };
  const png = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')}`;
  const put = (extra) => call('/tenant', { token: A.token, method: 'PUT', body: { ...body, ...extra } });
  assert.equal((await put({ logo: png, locale: 'en-gh' })).status, 200);
  assert.equal((await put({})).status, 200);
  let t = (await call('/auth/me', { token: A.token })).data.tenant;
  assert.equal(t.logo, png, 'left alone when not sent');
  assert.equal(t.locale, 'en-GH');
  assert.equal((await put({ logo: 'data:image/png;base64,aGVsbG8=' })).status, 400, 'not a picture');
  assert.equal((await put({ logo: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 400);
  assert.equal((await put({ locale: 'not a locale!' })).status, 400);
  assert.equal((await put({ logo: '', locale: '' })).status, 200);
  assert.equal((await put({ currency: 'EUR' })).status, 409);

  const email = `currency-admin-${run}@example.test`;
  await adminPool.query(`INSERT INTO users (email, password_hash, full_name, is_platform_admin, email_verified_at)
                         VALUES ($1, $2, 'Currency Admin', true, now())`, [email, await bcrypt.hash('admin-pass-1', 4)]);
  const admin = (await call('/auth/login', { method: 'POST', body: { email, password: 'admin-pass-1' } })).data.token;
  const override = (currency, token = admin, reason = 'Chosen wrongly at sign-up') =>
    call(`/platform/tenants/${A.id}/currency`, { token, method: 'POST', body: { currency, reason } });
  assert.equal((await override('EUR', A.token)).status, 403, 'not the business itself');
  assert.equal((await override('EUR', admin, '')).status, 400, 'needs a reason');
  assert.equal((await override('EUR')).status, 200);
  assert.ok((await call('/audit?action=tenant.currency_overridden', { token: A.token })).data.length);
  assert.equal((await override(me.currency)).status, 200);
});

test('US-301: a store has its own time zone and tax rules; a register knows its device', async () => {
  const rate = await adminPool.query(
    `INSERT INTO tax_rates (tenant_id, name, rate, inclusive) VALUES ($1, 'Free zone', 0, false) RETURNING id`, [A.id]);
  const free = rate.rows[0].id;
  const info = (await call('/stores', { token: A.token })).data;
  const vat = info.tax_rates.find((r) => r.name === 'VAT').id;
  const save = (body, token = A.token) => call(`/stores/${A.store}`, { token, method: 'PUT', body });
  assert.equal((await save({ timezone: 'Mars/Olympus' })).status, 400);
  const other = await save({ timezone: 'Asia/Tokyo' }, B.token);
  assert.ok([403, 404].includes(other.status), `not another business: ${JSON.stringify(other.data)}`);
  assert.equal((await adminPool.query('SELECT timezone FROM stores WHERE id = $1', [A.store])).rows[0].timezone, null);
  assert.equal((await save({ timezone: 'Asia/Tokyo', tax_rules: [{ tax_rate_id: vat, applied_tax_rate_id: free }] })).status, 200);
  const rows = (await call(`/products?till=1&store_id=${A.store}`, { token: A.token })).data;
  assert.equal(rows.find((p) => p.id === A.product).tax_name, 'Free zone', 'the till prices with the store rule');
  const day = await withTenant(A.id, async (c) => (await c.query('SELECT store_tz($1) AS tz', [A.store])).rows[0].tz);
  assert.equal(day, 'Asia/Tokyo');
  assert.equal((await call('/reports/dashboard', { token: A.token })).status, 200);
  assert.equal((await call('/reports/sales?group=day', { token: A.token })).status, 200);

  const shift = (await call('/shifts/open', { token: A.token, method: 'POST', body: { register_id: A.register, opening_float_cents: 0 } }));
  assert.ok([201, 409].includes(shift.status), JSON.stringify(shift.data));
  const sale = await call('/sales', { token: A.token, method: 'POST', body: {
    register_id: A.register, idempotency_key: crypto.randomUUID(), lines: [{ product_id: A.product, qty: 1 }], payments: [{ method: 'cash', amount_cents: 1000 }] } });
  assert.equal(sale.status, 201, JSON.stringify(sale.data));
  assert.equal(sale.data.tax_cents, 0);
  assert.equal(sale.data.total_cents, 1000);
  assert.equal((await save({ timezone: '', tax_rules: [] })).status, 200);

  const beat = (device_id) => call(`/registers/${A.register}/heartbeat`, { token: A.token, method: 'POST', body: { queued_sales: 0, device_id } });
  assert.equal((await beat('device-one')).status, 204);
  assert.equal((await beat('device-two')).status, 204);
  const reg = (await adminPool.query('SELECT device_id, device_changed_at FROM registers WHERE id = $1', [A.register])).rows[0];
  assert.equal(reg.device_id, 'device-two');
  assert.ok(reg.device_changed_at);
  assert.ok((await call('/audit?action=register.device_changed', { token: A.token })).data.length);
});

test('US-402: lines removed from a basket are logged', async () => {
  const send = (removals) => call('/sales/line-removals', { token: A.token, method: 'POST', body: { removals } });
  assert.equal((await send([])).status, 400);
  assert.equal((await send([{ product_id: A.product, register_id: A.register, qty: 2, at: new Date().toISOString() }])).status, 204);
  const [entry] = (await call('/audit?action=basket.line_removed', { token: A.token })).data;
  assert.equal(entry.details.qty, 2);
  assert.equal(entry.details.product, 'Widget');
});

test('US-201: staff are invited by email, set their own password, and the link works once', async () => {
  const email = `invitee-${run}@example.test`;
  const added = await call('/staff', { token: A.token, method: 'POST', body: { email, full_name: 'New Person', role: 'cashier' } });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.invited, true);
  assert.equal(added.data.temp_password, undefined);
  const listed = async () => (await call('/staff', { token: A.token })).data.find((m) => m.email === email);
  assert.equal((await listed()).invite_pending, true);
  const first = emailedToken(email, 'invite');
  assert.equal((await call(`/staff/${added.data.id}/invite`, { token: A.token, method: 'POST' })).status, 200);
  const token = emailedToken(email, 'invite');
  const accept = (t, password = 'my-own-pass-1') => call('/auth/invite', { method: 'POST', body: { token: t, password } });
  assert.equal((await accept(first)).status, 400, 'a resent invitation replaces the old one');
  assert.equal((await accept(token, 'short')).status, 400);
  const days = (await adminPool.query(`SELECT extract(epoch FROM i.expires_at - i.created_at) / 86400 AS d
    FROM staff_invites i JOIN users u ON u.id = i.user_id WHERE u.email = $1`, [email])).rows[0].d;
  assert.equal(Math.round(Number(days)), 7);
  assert.equal((await accept(token)).status, 200);
  assert.equal((await accept(token)).status, 400, 'once only');
  assert.equal((await call('/auth/login', { method: 'POST', body: { email, password: 'my-own-pass-1' } })).status, 200);
  assert.equal((await listed()).invite_pending, false);
  assert.equal((await call(`/staff/${added.data.id}/invite`, { token: A.token, method: 'POST' })).status, 409);
});

test('US-407: a receipt can be downloaded as PDF, emailed and texted', async () => {
  const [sale] = (await call('/sales', { token: A.token })).data;
  assert.ok(sale, 'there is a sale');
  const res = await fetch(`${base}/api/sales/${sale.id}/receipt.pdf`, { headers: { Authorization: `Bearer ${A.token}` } });
  assert.equal(res.status, 200);
  assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  const send = (body, token = A.token) => call(`/sales/${sale.id}/receipt`, { token, method: 'POST', body });
  assert.equal((await send({})).status, 400);
  assert.equal((await send({ email: 'nonsense' })).status, 400);
  const to = `buyer-${run}@example.test`;
  assert.equal((await send({ email: to })).status, 200);
  const mail = outbox.findLast((m) => m.to === to);
  assert.ok(mail.text.includes('TOTAL'));
  assert.equal(mail.attachments[0].contentType, 'application/pdf');
  assert.equal((await send({ phone: '+233 24 400 1234' })).status, 200);
  assert.ok(smsOutbox.at(-1).text.includes('total'));
  assert.notEqual((await send({ email: to }, B.token)).status, 200, 'not another business');
});

test('US-1103: trial reminders go on days 7, 12 and 14, once each', async () => {
  const at = (day) => adminPool.query(
    `UPDATE tenants SET subscription_status = 'trialing', status = 'active', trial_ends_at = now() + interval '14 days' - make_interval(days => $2) - interval '1 hour'
      WHERE id = $1`, [A.id, day - 1]);
  const before = (await adminPool.query('SELECT status, subscription_status, trial_ends_at FROM tenants WHERE id = $1', [A.id])).rows[0];
  await adminPool.query("UPDATE tenants SET trial_reminders_sent = '{}' WHERE id = $1", [A.id]);
  const mails = async () => {
    const from = outbox.length;
    await sendTrialReminders();
    return outbox.slice(from).filter((m) => m.to === A.email && /free trial/.test(m.subject)).length;
  };
  try {
    for (const [day, expected] of [[6, 0], [7, 1], [7, 0], [11, 0], [12, 1], [14, 1], [14, 0]]) {
      await at(day);
      assert.equal(await mails(), expected, `day ${day}`);
    }
  } finally {
    await adminPool.query('UPDATE tenants SET subscription_status = $2, trial_ends_at = $3, status = $4 WHERE id = $1', [A.id, before.subscription_status, before.trial_ends_at, before.status]);
  }
});

test('email goes through SMTP when a transport is set, but never to .test addresses', async () => {
  const sent = [];
  setTransport({ sendMail: async (m) => sent.push(m) });
  try {
    await sendMail({ to: 'someone@example.com', subject: 'Hello', text: 'Hi' });
    await sendMail({ to: 'demo@shop.test', subject: 'Hello', text: 'Hi' });
  } finally {
    setTransport(null);
  }
  assert.deepEqual(sent.map((m) => m.to), ['someone@example.com']);
});

test('US-504: a shift cannot close over a held basket or a payment in progress', async () => {
  const opened = await call('/shifts/open', { token: A.token, method: 'POST', body: { register_id: A.register, opening_float_cents: 0 } });
  assert.ok([201, 409].includes(opened.status));
  const shift = (await call(`/shifts/current?register_id=${A.register}`, { token: A.token })).data;
  const held = await call('/sales/held', { token: A.token, method: 'POST', body: {
    register_id: A.register, label: 'Waiting', payload: { lines: [{ product_id: A.product, qty: 1 }] } } });
  assert.ok(held.status < 300, JSON.stringify(held.data));
  const close = (extra = {}) => call(`/shifts/${shift.id}/close`, { token: A.token, method: 'POST', body: { counted_cash_cents: shift.expected_cash_cents, ...extra } });
  // A mobile money request still waiting on a customer's phone blocks the close.
  await adminPool.query(`INSERT INTO momo_requests (tenant_id, store_id, register_id, provider, provider_ref, phone, amount_cents, currency)
    VALUES ($1, $2, $3, 'mock_momo', $4, '0244000000', 100, 'USD')`, [A.id, A.store, A.register, `wait-${run}`]);
  const paying = await close({ discard_held: true });
  assert.equal(paying.status, 409);
  assert.match(paying.data.error, /payment is still in progress/);
  await adminPool.query("UPDATE momo_requests SET status = 'failed' WHERE register_id = $1 AND status = 'pending'", [A.register]);
  await adminPool.query("UPDATE card_payment_intents SET status = 'canceled' WHERE register_id = $1 AND status = 'processing'", [A.register]);
  const refused = await close();
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /on hold/);
  assert.equal((await close({ discard_held: true })).status, 200);
});
