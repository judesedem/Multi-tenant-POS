import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { badRequest, date, tx, uuid } from '../http.js';
import { pdfReport } from '../pdf.js';
import { settlementReport } from '../settlements.js';
import { addDays, backtest, forecastDays, staffingGuide, stockCover, WEEKDAYS } from '../forecast.js';

const router = Router();
router.use(requirePermission('reports.view'));

// Filters shared by all reports: tenant-local date range, optional store and register.
function filters(req) {
  const today = new Date().toISOString().slice(0, 10);
  const from = date(req.query.from, new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10));
  const to = date(req.query.to, today);
  if (from > to) throw badRequest('"From" must be on or before "to"');
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const registerId = req.query.register_id ? uuid(req.query.register_id, 'register_id') : null;
  return { from, to, storeId, registerId };
}

const LOCAL = '(s.sold_at AT TIME ZONE store_tz(s.store_id))';  // US-301: each store's own day
const RANGE = `${LOCAL}::date BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR s.store_id = $3) AND ($4::uuid IS NULL OR s.register_id = $4)`;

// US-801: today at a glance, plus the last 30 days for context.
router.get('/dashboard', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const out = await tx(req, async (c) => {
    const today = (await c.query(
      `SELECT coalesce(sum(s.total_cents), 0)::int AS net_sales_cents,
              count(*) FILTER (WHERE s.kind = 'sale')::int AS transactions,
              coalesce(sum(s.total_cents) FILTER (WHERE s.kind = 'sale'), 0)::int AS gross_sales_cents,
              coalesce(-sum(s.total_cents) FILTER (WHERE s.kind = 'refund'), 0)::int AS refunds_cents,
              coalesce(sum(s.discount_cents), 0)::int AS discounts_cents,
              coalesce(sum(s.tax_cents), 0)::int AS tax_cents
         FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE ${LOCAL}::date = (now() AT TIME ZONE store_tz(s.store_id))::date AND ($1::uuid IS NULL OR s.store_id = $1)`,
      [storeId])).rows[0];
    today.avg_basket_cents = today.transactions ? Math.round(today.gross_sales_cents / today.transactions) : 0;

    const yesterday = (await c.query(
      `SELECT coalesce(sum(s.total_cents), 0)::int AS net_sales_cents,
              count(*) FILTER (WHERE s.kind = 'sale')::int AS transactions
         FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE ${LOCAL}::date = (now() AT TIME ZONE store_tz(s.store_id))::date - 1
          AND ${LOCAL}::time <= (now() AT TIME ZONE t.timezone)::time
          AND ($1::uuid IS NULL OR s.store_id = $1)`, [storeId])).rows[0];

    const daily = (await c.query(
      `SELECT d::date AS day, coalesce(x.net_cents, 0)::int AS net_cents, coalesce(x.n, 0)::int AS transactions
         FROM (SELECT timezone FROM tenants) t
         CROSS JOIN generate_series((now() AT TIME ZONE t.timezone)::date - 29, (now() AT TIME ZONE t.timezone)::date, '1 day') d
         LEFT JOIN (
           SELECT (s.sold_at AT TIME ZONE tt.timezone)::date AS day, sum(s.total_cents) AS net_cents,
                  count(*) FILTER (WHERE s.kind = 'sale') AS n
             FROM sales s CROSS JOIN (SELECT timezone FROM tenants) tt
            WHERE s.sold_at > now() - interval '31 days' AND ($1::uuid IS NULL OR s.store_id = $1)
            GROUP BY 1) x ON x.day = d::date
        ORDER BY d`, [storeId])).rows;

    const hourly = (await c.query(
      `SELECT h AS hour, coalesce(x.net_cents, 0)::int AS net_cents
         FROM generate_series(0, 23) h
         LEFT JOIN (
           SELECT extract(hour FROM ${LOCAL})::int AS hour, sum(s.total_cents) AS net_cents
             FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t
            WHERE ${LOCAL}::date = (now() AT TIME ZONE store_tz(s.store_id))::date AND ($1::uuid IS NULL OR s.store_id = $1)
            GROUP BY 1) x ON x.hour = h
        ORDER BY h`, [storeId])).rows;

    const top = (await c.query(
      `SELECT l.name, sum(l.qty)::int AS qty, sum(l.total_cents)::int AS net_cents
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE ${LOCAL}::date > (now() AT TIME ZONE store_tz(s.store_id))::date - 7 AND ($1::uuid IS NULL OR s.store_id = $1)
        GROUP BY l.name ORDER BY net_cents DESC LIMIT 5`, [storeId])).rows;

    const tenders = (await c.query(
      `SELECT p.method, sum(p.amount_cents - p.change_cents)::int AS net_cents
         FROM payments p JOIN sales s ON s.id = p.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE ${LOCAL}::date = (now() AT TIME ZONE store_tz(s.store_id))::date AND ($1::uuid IS NULL OR s.store_id = $1)
        GROUP BY p.method ORDER BY net_cents DESC`, [storeId])).rows;

    // US-603: items at or below their reorder point.
    const lowStock = (await c.query(
      `SELECT p.id, p.name, p.variant_name, p.reorder_point, p.reorder_qty, st.id AS store_id, st.name AS store_name,
              coalesce(sl.qty, 0) AS qty
         FROM products p CROSS JOIN stores st
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = st.id
        WHERE p.active AND p.track_stock AND p.reorder_point IS NOT NULL AND st.active
          AND coalesce(sl.qty, 0) <= p.reorder_point AND ($1::uuid IS NULL OR st.id = $1)
          AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)
        ORDER BY coalesce(sl.qty, 0) - p.reorder_point, p.name`, [storeId])).rows;

    return { today, yesterday, daily, hourly, top, tenders, low_stock: lowStock.slice(0, 8), low_stock_count: lowStock.length };
  });
  res.json(out);
});

// US-802 / US-804: sales grouped by product, category, cashier, store or day.
const GROUPS = {
  product: { key: 'l.sku', label: "max(l.name)", lines: true },
  category: { key: "coalesce(nullif(l.category_name, ''), 'Uncategorised')", label: "coalesce(nullif(max(l.category_name), ''), 'Uncategorised')", lines: true },
  cashier: { key: 'u.full_name', label: 'u.full_name', lines: false },
  store: { key: 'st.name', label: 'st.name', lines: false },
  day: { key: `${LOCAL}::date`, label: `to_char(${LOCAL}::date, 'YYYY-MM-DD')`, lines: false },
  payment: { key: 'p.method', label: 'p.method', lines: false, payments: true },
};

export const SALES_GROUPS = Object.keys(GROUPS);

/** Sales grouped one way over a tenant-local date range (also used by scheduled emails, US-805). */
export async function salesReport(c, { from, to, storeId = null, registerId = null, group = 'product' }) {
  const g = GROUPS[group];
  let sql;
  if (g.lines) {
    sql = `SELECT ${g.label} AS label, sum(l.qty)::int AS qty, sum(l.unit_price_cents * l.qty)::int AS gross_cents,
                  sum(l.discount_cents)::int AS discount_cents, sum(l.tax_cents)::int AS tax_cents,
                  sum(l.total_cents)::int AS net_cents,
                  sum(l.unit_cost_cents * l.qty)::int AS cost_cents,
                  -- Revenue excluding tax, minus cost (same formula for inclusive and exclusive tax).
                  sum(l.total_cents - l.tax_cents - l.unit_cost_cents * l.qty)::int AS profit_cents,
                  -- US-804: margin on revenue excluding tax. Each line keeps the cost at the
                  -- time of sale, so later cost changes never restate past periods.
                  round(100.0 * sum(l.total_cents - l.tax_cents - l.unit_cost_cents * l.qty)
                        / nullif(sum(l.total_cents - l.tax_cents), 0), 1)::float AS margin_pct
             FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
            WHERE ${RANGE} GROUP BY ${g.key} ORDER BY net_cents DESC`;
  } else if (g.payments) {
    sql = `SELECT ${g.label} AS label, count(DISTINCT s.id)::int AS transactions,
                  sum(p.amount_cents - p.change_cents)::int AS net_cents
             FROM payments p JOIN sales s ON s.id = p.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
            WHERE ${RANGE} GROUP BY ${g.key} ORDER BY net_cents DESC`;
  } else {
    sql = `SELECT ${g.label} AS label, count(*) FILTER (WHERE s.kind = 'sale')::int AS transactions,
                  count(*) FILTER (WHERE s.kind = 'refund')::int AS refunds,
                  sum(s.subtotal_cents)::int AS gross_cents, sum(s.discount_cents)::int AS discount_cents,
                  sum(s.tax_cents)::int AS tax_cents, sum(s.total_cents)::int AS net_cents
             FROM sales s JOIN stores st ON st.id = s.store_id
             JOIN memberships m ON m.id = s.cashier_id JOIN users u ON u.id = m.user_id
             CROSS JOIN (SELECT timezone FROM tenants) t
            WHERE ${RANGE} GROUP BY ${g.key} ORDER BY ${group === 'day' ? g.key : 'net_cents DESC'}`;
  }
  return (await c.query(sql, [from, to, storeId, registerId])).rows;
}

router.get('/sales', async (req, res) => {
  const f = filters(req);
  const group = GROUPS[req.query.group] ? req.query.group : 'product';
  const rows = await tx(req, (c) => salesReport(c, { ...f, group }));
  await send(req, res, rows, `sales-by-${group}-${f.from}-to-${f.to}`, { title: `Sales by ${group}`, ...f });
});

// US-803: tax collected by rate. Net of refunds, so it matches receipts exactly.
export async function taxReport(c, { from, to, storeId = null, registerId = null }) {
  return (await c.query(
    `SELECT coalesce(nullif(l.tax_name, ''), 'No tax') AS label, (l.tax_rate * 100)::numeric(6,2) AS rate_pct,
            l.tax_inclusive AS inclusive,
            sum(l.total_cents - l.tax_cents)::int AS taxable_cents,
            sum(l.tax_cents)::int AS tax_cents,
            sum(l.total_cents)::int AS gross_cents
       FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
      WHERE ${RANGE}
      GROUP BY 1, 2, 3 ORDER BY 1`, [from, to, storeId, registerId])).rows;
}

router.get('/tax', async (req, res) => {
  const f = filters(req);
  const rows = await tx(req, (c) => taxReport(c, f));
  await send(req, res, rows, `tax-${f.from}-to-${f.to}`, { title: 'Tax report', ...f });
});

export function reportCsv(rows) {
  const cols = rows.length ? Object.keys(rows[0]) : ['label'];
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    // Neutralise spreadsheet formula injection and quote when needed.
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
}

/** The same rows as the screen and the CSV, laid out as a table with money in whole units. */
async function sendPdf(req, res, rows, name, { title, from, to }) {
  const tenant = await tx(req, async (c) => (await c.query('SELECT name, currency FROM tenants')).rows[0]);
  const keys = rows.length ? Object.keys(rows[0]) : ['label'];
  const money = (k) => k.endsWith('_cents');
  const cell = (k, v) => (money(k) ? (Number(v || 0) / 100).toFixed(2) : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v ?? ''));
  const table = rows.map((r) => Object.fromEntries(keys.map((k) => [k, cell(k, r[k])])));
  if (rows.length > 1) {
    table.push({ _total: true, ...Object.fromEntries(keys.map((k, i) => [k,
      i === 0 ? 'Total' : money(k) ? cell(k, rows.reduce((s, r) => s + (Number(r[k]) || 0), 0)) : ''])) });
  }
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${name}.pdf"`);
  res.send(pdfReport({
    title: `${title}: ${tenant.name}`,
    lines: [`${from} to ${to}`, `Amounts in ${tenant.currency}.`],
    columns: keys.map((k) => ({ key: k, label: k === 'label' ? 'Name' : k.replace(/_cents$/, '').replace(/_pct$/, ' %').replace(/_/g, ' '),
      align: k === 'label' ? 'left' : 'right' })),
    rows: table,
    footer: `TillCloud - ${tenant.name}`,
  }));
}

async function send(req, res, rows, name, pdf) {
  if (pdf && req.query.format === 'pdf') return sendPdf(req, res, rows, name, pdf);
  if (req.query.format !== 'csv') return res.json(rows);
  const body = reportCsv(rows);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}.csv"`);
  res.send(body);
}

// US-507: daily settlement per gateway, compared with what the tills recorded.
router.get('/settlements', async (req, res) => {
  const { from, to } = filters(req);
  const rows = await tx(req, (c) => settlementReport(c, from, to));
  send(req, res, rows, `settlements-${from}-to-${to}`);
});

// ---------------------------------------------------------------- US-806 store comparison & forecast

/** The same metrics for every store over a tenant-local date range. */
export async function storeMetrics(c, from, to) {
  const rows = (await c.query(
    `WITH t AS (SELECT timezone FROM tenants),
     r AS (SELECT ($1::date)::timestamp AT TIME ZONE t.timezone AS start_at, ($2::date + 1)::timestamp AT TIME ZONE t.timezone AS end_at FROM t),
     s AS (SELECT s.* FROM sales s, r WHERE s.sold_at >= r.start_at AND s.sold_at < r.end_at)
     SELECT st.id AS store_id, st.name,
            coalesce(sum(s.total_cents), 0)::bigint AS net_cents,
            count(s.id) FILTER (WHERE s.kind = 'sale')::int AS transactions,
            count(s.id) FILTER (WHERE s.kind = 'refund')::int AS refunds,
            coalesce(-sum(s.total_cents) FILTER (WHERE s.kind = 'refund'), 0)::bigint AS refunds_cents,
            coalesce(sum(s.total_cents) FILTER (WHERE s.kind = 'sale'), 0)::bigint AS sales_cents,
            coalesce(sum(s.discount_cents), 0)::bigint AS discount_cents,
            count(s.id) FILTER (WHERE s.kind = 'sale' AND s.customer_id IS NOT NULL)::int AS with_customer,
            count(DISTINCT (s.sold_at AT TIME ZONE (SELECT timezone FROM t))::date)::int AS days_traded,
            (SELECT coalesce(sum(l.qty), 0) FROM sale_lines l JOIN s s2 ON s2.id = l.sale_id WHERE s2.store_id = st.id AND s2.kind = 'sale')::int AS items,
            (SELECT coalesce(sum(l.total_cents - l.tax_cents - l.unit_cost_cents * l.qty), 0) FROM sale_lines l JOIN s s2 ON s2.id = l.sale_id WHERE s2.store_id = st.id)::bigint AS profit_cents,
            (SELECT coalesce(sum(l.total_cents - l.tax_cents), 0) FROM sale_lines l JOIN s s2 ON s2.id = l.sale_id WHERE s2.store_id = st.id)::bigint AS revenue_ex_tax_cents,
            (SELECT coalesce(sum(extract(epoch FROM least(coalesce(sh.closed_at, now()), r.end_at) - greatest(sh.opened_at, r.start_at))), 0) / 3600
               FROM shifts sh JOIN registers rg ON rg.id = sh.register_id, r
              WHERE rg.store_id = st.id AND sh.opened_at < r.end_at AND coalesce(sh.closed_at, now()) > r.start_at)::float8 AS shift_hours
       FROM stores st LEFT JOIN s ON s.store_id = st.id
      GROUP BY st.id, st.name ORDER BY st.name`, [from, to])).rows;
  return rows.map((r) => {
    const n = (k) => Number(r[k]);
    const out = { store_id: r.store_id, name: r.name, net_cents: n('net_cents'), transactions: r.transactions, refunds: r.refunds,
      refunds_cents: n('refunds_cents'), discount_cents: n('discount_cents'), items: r.items, days_traded: r.days_traded,
      profit_cents: n('profit_cents'), shift_hours: Math.round(r.shift_hours * 10) / 10 };
    out.avg_basket_cents = r.transactions ? Math.round(n('sales_cents') / r.transactions) : 0;
    out.items_per_sale = r.transactions ? Math.round((10 * r.items) / r.transactions) / 10 : 0;
    out.margin_pct = n('revenue_ex_tax_cents') ? Math.round((1000 * n('profit_cents')) / n('revenue_ex_tax_cents')) / 10 : null;
    out.refund_rate_pct = r.transactions ? Math.round((1000 * r.refunds) / r.transactions) / 10 : 0;
    out.customer_pct = r.transactions ? Math.round((1000 * r.with_customer) / r.transactions) / 10 : 0;
    out.sales_per_shift_hour_cents = out.shift_hours >= 0.1 ? Math.round(out.net_cents / out.shift_hours) : null;
    out.sales_per_day_cents = r.days_traded ? Math.round(out.net_cents / r.days_traded) : 0;
    return out;
  });
}

const COMPARED = ['net_cents', 'transactions', 'avg_basket_cents', 'items_per_sale', 'profit_cents', 'margin_pct', 'refund_rate_pct',
  'customer_pct', 'sales_per_shift_hour_cents', 'sales_per_day_cents'];
const pctChange = (a, b) => (a == null || b == null || !b ? null : Math.round((1000 * (a - b)) / Math.abs(b)) / 10);

router.get('/stores', async (req, res) => {
  const { from, to } = filters(req);
  const len = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const prev = { from: addDays(from, -len), to: addDays(from, -1) };
  const { now, before } = await tx(req, async (c) => ({ now: await storeMetrics(c, from, to), before: await storeMetrics(c, prev.from, prev.to) }));
  const total = now.reduce((s, r) => s + r.net_cents, 0);
  const stores = now.map((r) => {
    const p = before.find((b) => b.store_id === r.store_id);
    return { ...r, share_pct: total ? Math.round((1000 * r.net_cents) / total) / 10 : 0, previous: p,
      change_pct: Object.fromEntries(COMPARED.map((k) => [k, pctChange(r[k], p?.[k])])) };
  }).sort((a, b) => b.net_cents - a.net_cents).map((r, i) => ({ ...r, rank: i + 1 }));
  if (req.query.format === 'csv') {
    return send(req, res, stores.map((r) => ({ rank: r.rank, store: r.name, net_sales: (r.net_cents / 100).toFixed(2),
      change_pct: r.change_pct.net_cents ?? '', share_pct: r.share_pct, transactions: r.transactions, avg_basket: (r.avg_basket_cents / 100).toFixed(2),
      items_per_sale: r.items_per_sale, gross_profit: (r.profit_cents / 100).toFixed(2), margin_pct: r.margin_pct ?? '', refund_rate_pct: r.refund_rate_pct,
      customer_pct: r.customer_pct, shift_hours: r.shift_hours,
      sales_per_shift_hour: r.sales_per_shift_hour_cents == null ? '' : (r.sales_per_shift_hour_cents / 100).toFixed(2) })),
    `store-comparison-${from}-to-${to}`);
  }
  res.json({ from, to, previous: prev, total_net_cents: total, stores });
});

// Forecast for one store (or all): daily sales, a staffing guide and stock cover.
router.get('/forecast', async (req, res) => {
  const storeId = req.query.store_id ? uuid(req.query.store_id, 'store_id') : null;
  const horizon = Math.min(28, Math.max(7, Number(req.query.days) || 14));
  const perStaffHour = Math.min(200, Math.max(1, Number(req.query.per_staff_hour) || 20));
  const WEEKS = 8;
  const out = await tx(req, async (c) => {
    const today = (await c.query('SELECT (now() AT TIME ZONE timezone)::date::text AS d FROM tenants')).rows[0].d;
    // History: the 9 weeks before today, plus the week before that for the accuracy check.
    const history = (await c.query(
      `SELECT d::date::text AS day, coalesce(x.net_cents, 0)::int AS net_cents, coalesce(x.n, 0)::int AS transactions
         FROM generate_series($1::date - ${WEEKS * 7 + 7}, $1::date - 1, '1 day') d
         LEFT JOIN (
           SELECT (s.sold_at AT TIME ZONE t.timezone)::date AS day, sum(s.total_cents) AS net_cents, count(*) FILTER (WHERE s.kind = 'sale') AS n
             FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t
            WHERE s.sold_at >= ($1::date - ${WEEKS * 7 + 8})::timestamp AT TIME ZONE t.timezone AND ($2::uuid IS NULL OR s.store_id = $2)
            GROUP BY 1) x ON x.day = d::date
        ORDER BY d`, [today, storeId])).rows;
    const recent = history.slice(-WEEKS * 7);
    const fc = forecastDays(recent, { start: today, horizon, weeks: WEEKS });
    const hourly = (await c.query(
      `SELECT extract(dow FROM s.sold_at AT TIME ZONE t.timezone)::int AS weekday, extract(hour FROM s.sold_at AT TIME ZONE t.timezone)::int AS hour,
              count(*)::int AS transactions
         FROM sales s CROSS JOIN (SELECT timezone FROM tenants) t
        WHERE s.kind = 'sale' AND (s.sold_at AT TIME ZONE t.timezone)::date BETWEEN $1::date - ${WEEKS * 7} AND $1::date - 1
          AND ($2::uuid IS NULL OR s.store_id = $2)
        GROUP BY 1, 2`, [today, storeId])).rows;
    let stock = [];
    if (storeId) {
      const products = (await c.query(
        `SELECT p.id, p.name, p.variant_name, p.sku, p.reorder_point, coalesce(sl.qty, 0) AS qty,
                coalesce((SELECT sum(l.qty_sent) FROM stock_transfer_lines l JOIN stock_transfers tr ON tr.id = l.transfer_id
                           WHERE tr.status = 'in_transit' AND tr.to_store_id = $1 AND l.product_id = p.id), 0)::int AS incoming,
                coalesce((SELECT sum(l.qty) FROM sale_lines l JOIN sales s ON s.id = l.sale_id CROSS JOIN (SELECT timezone FROM tenants) t
                           WHERE l.product_id = p.id AND s.store_id = $1
                             AND (s.sold_at AT TIME ZONE t.timezone)::date BETWEEN $2::date - 28 AND $2::date - 1), 0)::int AS sold
           FROM products p LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.store_id = $1
          WHERE p.track_stock AND p.active AND NOT EXISTS (SELECT 1 FROM products v WHERE v.parent_id = p.id)`, [storeId, today])).rows;
      stock = stockCover(products.filter((p) => p.sold > 0), { horizon, trend: fc.trend });
    }
    return { today, history: recent, full: history, ...fc, hourly, stock };
  });
  res.json({
    store_id: storeId,
    horizon,
    method: `Same weekday over the last ${WEEKS} weeks, recent weeks weighted more, adjusted by the 4-week trend`,
    trend_pct: Math.round((out.trend - 1) * 1000) / 10,
    history: out.history.slice(-28),
    days: out.days,
    total_net_cents: out.days.reduce((s, d) => s + d.net_cents, 0),
    accuracy: backtest(out.full, { days: 7, weeks: WEEKS }),
    staffing: staffingGuide(out.hourly, { weeks: WEEKS, perStaffHour, trend: out.trend }).map((g) => ({ ...g, name: WEEKDAYS[g.weekday] })),
    per_staff_hour: perStaffHour,
    stock: out.stock,
  });
});

export default router;
