// US-1003: the daily sales journal, mapped to the chart of accounts, and its
// idempotent posting to accounting software.
//
// One journal per store per business day (in the business's time zone):
//   Dr  tender clearing accounts (cash, card, mobile money, other) - takings net of change and refunds
//   Cr  sales revenue, excluding tax and after discounts (by category if mapped)
//   Cr  sales tax payable
//   Dr  cost of goods sold / Cr inventory, at the cost recorded on each sale line
//   any difference between takings and sales goes to cash over and short, so the journal always balances.
//
// Idempotency: each posting has a reference (TC-20261203-1a2b3c, with -C1, -C2
// for corrections) that is recorded before it is sent and that the ledger
// deduplicates on. A failed or interrupted posting is retried with the same
// reference and lines, so it can never be booked twice. If the day changes
// after posting, only the difference is posted.
import crypto from 'node:crypto';
import { withAdmin, withTenant } from './db.js';
import { notFound } from './http.js';

export const DEFAULT_ACCOUNTS = {
  cash: { code: '1000', name: 'Cash on hand' },
  card: { code: '1010', name: 'Card payments clearing' },
  mobile_money: { code: '1020', name: 'Mobile money clearing' },
  other: { code: '1030', name: 'Other payments clearing' },
  inventory: { code: '1400', name: 'Inventory' },
  tax: { code: '2200', name: 'Sales tax payable' },
  revenue: { code: '4000', name: 'Sales' },
  cogs: { code: '5000', name: 'Cost of goods sold' },
  rounding: { code: '6900', name: 'Cash over and short' },
};
export const ACCOUNT_LABELS = {
  cash: 'Cash takings', card: 'Card takings', mobile_money: 'Mobile money takings', other: 'Other takings',
  revenue: 'Sales revenue', tax: 'Sales tax collected', cogs: 'Cost of goods sold', inventory: 'Inventory', rounding: 'Differences and rounding',
};
const DEBIT_NATURAL = new Set(['cash', 'card', 'mobile_money', 'other', 'cogs', 'rounding']);

export function accountsFor(settings) {
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_ACCOUNTS)) out[k] = { ...def, ...(settings?.accounts?.[k] || {}) };
  return out;
}

/** Signed amounts (+ = debit) merged by account, as journal lines. */
function toLines(entries) {
  const byCode = new Map();
  for (const e of entries) {
    if (!e.amount) continue;
    const cur = byCode.get(e.code) || { account_code: e.code, account_name: e.name, description: e.description, net: 0 };
    cur.net += e.amount;
    byCode.set(e.code, cur);
  }
  return [...byCode.values()].filter((l) => l.net !== 0).map((l) => ({
    account_code: l.account_code, account_name: l.account_name, description: l.description,
    debit_cents: l.net > 0 ? l.net : 0, credit_cents: l.net < 0 ? -l.net : 0,
  })).sort((a, b) => b.debit_cents - a.debit_cents || a.account_code.localeCompare(b.account_code));
}

const totals = (lines) => ({
  debit_cents: lines.reduce((s, l) => s + l.debit_cents, 0),
  credit_cents: lines.reduce((s, l) => s + l.credit_cents, 0),
});

/** The day's journal for one store, in the tenant's transaction. */
export async function buildJournal(c, { storeId, date }) {
  const store = (await c.query('SELECT name FROM stores WHERE id = $1', [storeId])).rows[0];
  if (!store) throw notFound('Store not found');
  const settings = (await c.query('SELECT * FROM accounting_settings')).rows[0];
  const acc = accountsFor(settings);
  const catAcc = settings?.category_accounts || {};
  const window = `(s.sold_at AT TIME ZONE store_tz(s.store_id))::date = $2::date AND s.store_id = $1`;
  const tenders = (await c.query(
    `SELECT p.method, sum(p.amount_cents - p.change_cents)::bigint AS net
       FROM payments p JOIN sales s ON s.id = p.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
      WHERE ${window} GROUP BY p.method`, [storeId, date])).rows;
  const byCat = (await c.query(
    `SELECT pr.category_id::text AS category_id, coalesce(cat.name, 'Uncategorised') AS category,
            sum(l.total_cents - l.tax_cents)::bigint AS revenue, sum(l.tax_cents)::bigint AS tax,
            sum(l.unit_cost_cents * l.qty)::bigint AS cost
       FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
       LEFT JOIN products pr ON pr.id = l.product_id LEFT JOIN categories cat ON cat.id = pr.category_id
      WHERE ${window} GROUP BY 1, 2`, [storeId, date])).rows;
  const counts = (await c.query(
    `SELECT count(*) FILTER (WHERE s.kind = 'sale')::int AS sales, count(*) FILTER (WHERE s.kind = 'refund')::int AS refunds
       FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t WHERE ${window}`, [storeId, date])).rows[0];

  const entries = [];
  const add = (key, amount, description, account = acc[key]) => entries.push({ code: account.code, name: account.name, description,
    amount: DEBIT_NATURAL.has(key) ? Number(amount) : -Number(amount) });
  for (const t of tenders) add(t.method, t.net, `${ACCOUNT_LABELS[t.method]}, ${store.name}`);
  for (const r of byCat) {
    const mapped = r.category_id && catAcc[r.category_id];
    add('revenue', r.revenue, `Sales${mapped ? `: ${r.category}` : ''}, ${store.name}`, mapped ? { ...acc.revenue, ...mapped } : acc.revenue);
  }
  const sum = (k) => byCat.reduce((s, r) => s + Number(r[k]), 0);
  add('tax', sum('tax'), `Sales tax collected, ${store.name}`);
  add('cogs', sum('cost'), `Cost of goods sold, ${store.name}`);
  add('inventory', sum('cost'), `Stock sold, ${store.name}`);
  // Balance: takings that do not match sales exactly (e.g. cash rounding).
  const net = entries.reduce((s, e) => s + e.amount, 0);
  if (net) entries.push({ code: acc.rounding.code, name: acc.rounding.name, description: `Difference between takings and sales, ${store.name}`, amount: -net });
  const lines = toLines(entries);
  return { date, store_id: storeId, store_name: store.name, sales: counts.sales, refunds: counts.refunds, lines, ...totals(lines) };
}

/** Lines that take `before` (a posted journal) to `after`. */
export function difference(before, after) {
  const entries = [];
  for (const l of before) entries.push({ code: l.account_code, name: l.account_name, description: `Correction: ${l.description}`, amount: -(l.debit_cents - l.credit_cents) });
  for (const l of after) entries.push({ code: l.account_code, name: l.account_name, description: `Correction: ${l.description}`, amount: l.debit_cents - l.credit_cents });
  return toLines(entries);
}

export const reference = (date, storeId, seq) => `TC-${date.replace(/-/g, '')}-${storeId.replace(/-/g, '').slice(0, 6)}${seq ? `-C${seq}` : ''}`;

// ---------------------------------------------------------------- simulated ledgers

/**
 * Stands in for the Xero and QuickBooks journal APIs. Like them, it accepts a
 * client reference and refuses to book the same reference twice for an
 * organisation: it returns the journal already booked. `failNext` makes the
 * next calls fail, to exercise retries.
 */
export const ledger = {
  books: new Map(),
  failNext: 0,
  async post(provider, org, journal) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error(`${provider === 'xero' ? 'Xero' : 'QuickBooks'} is unavailable (simulated)`);
    }
    const key = `${provider}:${org}:${journal.reference}`;
    const existing = this.books.get(key);
    if (existing) return { id: existing.id, duplicate: true };
    const t = totals(journal.lines);
    if (t.debit_cents !== t.credit_cents) throw new Error('Journal does not balance');
    const id = `${provider === 'xero' ? 'MJ' : 'JE'}-${crypto.randomBytes(5).toString('hex')}`;
    this.books.set(key, { id, ...journal });
    console.log(`[accounting] (simulated ${provider}) journal ${journal.reference} ${journal.date}: ${journal.lines.length} lines, ${t.debit_cents / 100}`);
    return { id, duplicate: false };
  },
  count(provider, org) {
    return [...this.books.keys()].filter((k) => k.startsWith(`${provider}:${org}:`)).length;
  },
};

/**
 * Posts one store's day. Returns { status: 'posted' | 'unchanged' | 'empty' | 'failed' | 'not_connected', reference, ... }.
 */
export async function postDay(tenantId, { storeId, date, memberId = null }) {
  const claim = await withTenant(tenantId, async (c) => {
    const settings = (await c.query('SELECT * FROM accounting_settings FOR UPDATE')).rows[0];
    if (!settings?.provider) return { status: 'not_connected' };
    // Serialise postings of the same store and day.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`journal:${tenantId}:${storeId}:${date}`]);
    const rows = (await c.query(
      'SELECT * FROM journal_postings WHERE store_id = $1 AND business_date = $2 ORDER BY seq', [storeId, date])).rows;
    // Retry an unfinished posting first, unchanged, under the same reference.
    const pending = rows.find((r) => r.status !== 'posted');
    if (pending) {
      await c.query("UPDATE journal_postings SET status = 'posting', attempts = attempts + 1 WHERE id = $1", [pending.id]);
      return { settings, row: pending };
    }
    const journal = await buildJournal(c, { storeId, date });
    const last = rows.at(-1);
    const lines = last ? difference(last.cumulative, journal.lines) : journal.lines;
    if (!lines.length) return { status: last ? 'unchanged' : 'empty', reference: last?.reference };
    const seq = last ? last.seq + 1 : 0;
    const row = (await c.query(
      `INSERT INTO journal_postings (tenant_id, store_id, business_date, seq, reference, provider, status, lines, cumulative, total_cents, attempts, posted_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, 'posting', $6, $7, $8, 1, $9) RETURNING *`,
      [storeId, date, seq, reference(date, storeId, seq), settings.provider, JSON.stringify(lines), JSON.stringify(journal.lines),
        totals(lines).debit_cents, memberId])).rows[0];
    return { settings, row };
  });
  if (!claim.row) return claim;
  const { settings, row } = claim;
  let result;
  try {
    const r = await ledger.post(row.provider, settings.external_org, {
      reference: row.reference, date: row.business_date instanceof Date ? row.business_date.toISOString().slice(0, 10) : String(row.business_date),
      narration: `TillCloud ${row.seq ? `correction ${row.seq} to ` : ''}daily sales ${date}`, lines: row.lines,
    });
    result = { status: 'posted', external_id: r.id, duplicate: r.duplicate };
  } catch (err) {
    result = { status: 'failed', error: String(err.message).slice(0, 300) };
  }
  await withTenant(tenantId, (c) => c.query(
    `UPDATE journal_postings SET status = $2, external_id = coalesce($3, external_id), error = $4,
            posted_at = CASE WHEN $2 = 'posted' THEN now() ELSE posted_at END WHERE id = $1`,
    [row.id, result.status, result.external_id || null, result.error || '']));
  return { ...result, reference: row.reference, seq: row.seq, correction: row.seq > 0, total_cents: Number(row.total_cents) };
}

/** Each store and day in a range, with its posting state, in the tenant's transaction. */
export async function dayStatuses(c, { from, to }) {
  const stores = (await c.query('SELECT id, name FROM stores ORDER BY name')).rows;
  const days = (await c.query(`SELECT d::date::text AS d FROM generate_series($1::date, $2::date, '1 day') d ORDER BY d DESC`, [from, to])).rows.map((r) => r.d);
  const postings = (await c.query(
    `SELECT store_id, business_date::text AS day, seq, reference, status, cumulative, external_id, error, posted_at, total_cents
       FROM journal_postings WHERE business_date BETWEEN $1 AND $2 ORDER BY seq`, [from, to])).rows;
  const out = [];
  for (const day of days) {
    for (const s of stores) {
      const j = await buildJournal(c, { storeId: s.id, date: day });
      const mine = postings.filter((p) => p.store_id === s.id && p.day === day);
      const posted = mine.filter((p) => p.status === 'posted');
      const failed = mine.find((p) => p.status !== 'posted');
      let status;
      if (failed) status = 'failed';
      else if (!posted.length) status = j.lines.length ? 'unposted' : 'empty';
      else status = difference(posted.at(-1).cumulative, j.lines).length ? 'changed' : 'posted';
      if (status === 'empty') continue;
      out.push({ date: day, store_id: s.id, store_name: s.name, status, sales: j.sales, refunds: j.refunds, total_cents: j.debit_cents,
        postings: mine.map((p) => ({ reference: p.reference, status: p.status, external_id: p.external_id, error: p.error, posted_at: p.posted_at,
          total_cents: Number(p.total_cents) })) });
    }
  }
  return out;
}

/**
 * Hourly: for businesses that post automatically, posts each store's days
 * from the last week that are unposted, changed or failed, once the
 * business's posting hour has passed.
 */
export async function autoPost() {
  const due = await withAdmin(async (c) => (await c.query(
    `SELECT a.tenant_id, (now() AT TIME ZONE t.timezone)::date::text AS today
       FROM accounting_settings a JOIN tenants t ON t.id = a.tenant_id
      WHERE a.auto_post AND a.provider IS NOT NULL AND t.status = 'active' AND t.closed_at IS NULL
        AND extract(hour FROM now() AT TIME ZONE t.timezone) >= a.posting_hour`)).rows);
  const out = { posted: 0, failed: 0 };
  for (const t of due) {
    const yesterday = new Date(Date.parse(`${t.today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const weekAgo = new Date(Date.parse(`${t.today}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
    const todo = await withTenant(t.tenant_id, (c) => dayStatuses(c, { from: weekAgo, to: yesterday }));
    for (const d of todo.filter((x) => x.status !== 'posted')) {
      const r = await postDay(t.tenant_id, { storeId: d.store_id, date: d.date });
      if (r.status === 'posted') out.posted++;
      if (r.status === 'failed') out.failed++;
    }
  }
  return out;
}
