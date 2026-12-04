// US-106: owners can take all of their business's data away (JSON, or CSV
// files in a zip) and close the account. Closing starts a 30-day window in
// which owners can still sign in to export or reopen; then it is deleted.
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { adminPool, withAdmin } from '../db.js';
import { revokeSessions } from '../auth.js';
import { HttpError, audit, badRequest, forbidden, str, tx } from '../http.js';
import { sendMail } from '../mailer.js';
import { config } from '../config.js';
import { zip } from '../zip.js';

const router = Router();
export const RECOVERY_DAYS = 30;

const ownerOnly = (req, _res, next) => (req.auth.role === 'owner' && !req.auth.impersonationId
  ? next() : next(forbidden('Only an owner of the business can do this')));
router.use(ownerOnly);

// Every table holding the business's data, in an order that reads well.
// memberships is joined to users for names and emails.
const TABLES = ['stores', 'registers', 'memberships', 'roles', 'tax_rates', 'categories', 'products', 'modifier_groups', 'modifiers',
  'product_modifier_groups', 'price_lists', 'price_list_items', 'suppliers', 'purchase_orders', 'purchase_order_lines', 'stock_levels',
  'stock_movements', 'customers', 'customer_consent_events', 'loyalty_ledger', 'shifts', 'cash_movements', 'sales', 'sale_lines',
  'payments', 'held_baskets', 'dining_tables', 'table_orders', 'table_order_items', 'kitchen_tickets', 'momo_requests',
  'momo_webhook_events', 'settlement_batches', 'subscription_invoices', 'data_requests', 'api_keys', 'webhook_endpoints',
  'webhook_deliveries', 'audit_log'];
// Never handed out, even to the owner: password and PIN hashes, key hashes, secrets.
const SECRET = /(^|_)(hash|secret|secret_enc|password)$|^totp|^export$/;

export async function exportData(client) {
  const out = { exported_at: new Date().toISOString(), format_version: 1 };
  out.business = [(await client.query(
    `SELECT id, slug, name, business_type, currency, timezone, address, phone, receipt_header, receipt_footer, plan_code,
            subscription_status, created_at FROM tenants`)).rows[0]];
  for (const t of TABLES) {
    const sql = t === 'memberships'
      ? 'SELECT m.*, u.full_name, u.email FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY m.created_at'
      : `SELECT * FROM ${t}`;
    out[t] = (await client.query(sql)).rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !SECRET.test(k))));
  }
  return out;
}

const cell = (v) => {
  if (v == null) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Text that a spreadsheet would run as a formula is prefixed with ' (numbers like -1 are left alone).
  if (typeof v === 'string' && /^([=+@\t\r]|-(?!\d))/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function toCsv(rows) {
  if (!rows.length) return '';
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return `${[cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n')}\r\n`;
}

router.get('/export', async (req, res) => {
  const format = req.query.format === 'csv' ? 'csv' : 'json';
  const data = await tx(req, async (c) => {
    const d = await exportData(c);
    await audit(c, req, 'account.exported', 'tenant', req.auth.tenantId, { format, tables: TABLES.length + 1 });
    return d;
  });
  const slug = data.business[0].slug;
  const day = data.exported_at.slice(0, 10);
  if (format === 'json') {
    res.set('Content-Disposition', `attachment; filename="${slug}-${day}.json"`);
    return res.type('application/json').send(JSON.stringify(data));
  }
  const { exported_at: _a, format_version: _v, ...tables } = data;
  const files = Object.entries(tables).map(([name, rows]) => ({ name: `${slug}-${day}/${name}.csv`, data: `﻿${toCsv(rows)}` }));
  files.push({ name: `${slug}-${day}/README.txt`, data: `TillCloud export of ${data.business[0].name}, ${data.exported_at}.\r\n`
    + 'One CSV file per kind of record (UTF-8). Money is in minor units (cents). Ids link the files together.\r\n' });
  res.set('Content-Disposition', `attachment; filename="${slug}-${day}-csv.zip"`);
  res.type('application/zip').send(zip(files));
});

async function ownersOf(tenantId) {
  return (await adminPool.query(
    `SELECT u.email, u.full_name, t.name AS business FROM memberships m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
      WHERE m.tenant_id = $1 AND m.active AND m.role = 'owner'`, [tenantId])).rows;
}

router.post('/close', async (req, res) => {
  const b = req.body || {};
  const user = (await adminPool.query('SELECT password_hash FROM users WHERE id = $1', [req.auth.userId])).rows[0];
  if (!(await bcrypt.compare(String(b.password || ''), user.password_hash))) throw new HttpError(401, 'That password is not right');
  const reason = str(b.reason, { field: 'Reason', max: 500 });
  const t = await tx(req, async (c) => {
    const cur = (await c.query('SELECT slug, closed_at FROM tenants')).rows[0];
    if (cur.closed_at) throw new HttpError(409, 'This business is already closed');
    if (String(b.confirm_slug || '').trim().toLowerCase() !== cur.slug) throw badRequest(`Type the business ID (${cur.slug}) to confirm`);
    const row = (await c.query(
      `UPDATE tenants SET closed_at = now(), closed_by = $1, closure_reason = $2, deletion_due_at = now() + make_interval(days => $3),
              closure_reminded_at = NULL, subscription_status = CASE WHEN subscription_status = 'trialing' THEN 'trialing' ELSE 'canceled' END,
              canceled_at = coalesce(canceled_at, now()), cancel_at_period_end = false
        RETURNING name, deletion_due_at`, [req.auth.name, reason, RECOVERY_DAYS])).rows[0];
    await audit(c, req, 'account.closed', 'tenant', req.auth.tenantId, { reason, deletion_due_at: row.deletion_due_at });
    return row;
  });
  // Everyone else is signed out; owners can come back to export or reopen.
  await revokeSessions('tenant_id = $1 AND id <> $2', [req.auth.tenantId, req.auth.sessionId], 'business closed');
  const when = t.deletion_due_at.toISOString().slice(0, 10);
  for (const o of await ownersOf(req.auth.tenantId)) {
    await sendMail({ to: o.email, subject: `${o.business} has been closed`,
      text: `Hi ${o.full_name},\n\n${req.auth.name} closed ${o.business} on TillCloud. Staff can no longer sign in and nothing more will be charged.\n\n`
        + `You can still sign in as an owner to download your data or reopen the business until ${when}. After that, the business `
        + `and all its data will be permanently deleted.\n\n${config.appUrl}\n` }).catch((err) => console.error('[account] email failed', err));
  }
  res.json({ closed: true, deletion_due_at: t.deletion_due_at });
});

router.post('/reopen', async (req, res) => {
  const out = await tx(req, async (c) => {
    const r = (await c.query(
      `UPDATE tenants SET closed_at = NULL, closed_by = '', closure_reason = '', deletion_due_at = NULL, closure_reminded_at = NULL
        WHERE closed_at IS NOT NULL RETURNING subscription_status`)).rows[0];
    if (!r) throw new HttpError(409, 'This business is not closed');
    await audit(c, req, 'account.reopened', 'tenant', req.auth.tenantId, {});
    return r;
  });
  res.json({ reopened: true, subscription_status: out.subscription_status });
});

export default router;

/**
 * Hourly: reminds owners a week before deletion, and permanently deletes
 * businesses whose recovery window has passed, with the logins that belonged
 * to no other business.
 */
export async function purgeClosedAccounts(now = new Date()) {
  const remind = (await adminPool.query(
    `UPDATE tenants SET closure_reminded_at = $1 WHERE closed_at IS NOT NULL AND closure_reminded_at IS NULL
        AND deletion_due_at > $1 AND deletion_due_at <= $1::timestamptz + interval '7 days' RETURNING id, deletion_due_at`, [now])).rows;
  for (const t of remind) {
    for (const o of await ownersOf(t.id)) {
      await sendMail({ to: o.email, subject: `${o.business} will be permanently deleted on ${t.deletion_due_at.toISOString().slice(0, 10)}`,
        text: `Hi ${o.full_name},\n\nThis is a reminder that ${o.business} was closed and will be permanently deleted on `
          + `${t.deletion_due_at.toISOString().slice(0, 10)}. Sign in before then to download your data or reopen it.\n\n${config.appUrl}\n` })
        .catch((err) => console.error('[account] email failed', err));
    }
  }
  const due = (await adminPool.query(
    'SELECT id FROM tenants WHERE closed_at IS NOT NULL AND deletion_due_at <= $1', [now])).rows;
  for (const { id } of due) {
    await withAdmin(async (c) => {
      const t = (await c.query('SELECT id, slug, created_at, closed_at FROM tenants WHERE id = $1 AND deletion_due_at <= $2 FOR UPDATE', [id, now])).rows[0];
      if (!t) return;
      const users = (await c.query('SELECT user_id FROM memberships WHERE tenant_id = $1', [id])).rows.map((r) => r.user_id);
      await c.query('INSERT INTO deleted_accounts (tenant_id, slug, created_at, closed_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [t.id, t.slug, t.created_at, t.closed_at]);
      await c.query('DELETE FROM tenants WHERE id = $1', [id]);
      // Logins that now belong to no business go too (platform admins stay).
      await c.query(`DELETE FROM users u WHERE u.id = ANY($1::uuid[]) AND NOT u.is_platform_admin
                       AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)`, [users]);
    });
  }
  return { reminded: remind.length, deleted: due.length };
}
