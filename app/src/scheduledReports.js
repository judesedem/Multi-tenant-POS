// US-805: report emails on a schedule, as a PDF or CSV attachment, with an
// unsubscribe link. The numbers come from the same queries as the Reports
// page, over the period just ended in the business's own time zone.
import { adminPool, withAdmin, withTenant } from './db.js';
import { config } from './config.js';
import { sendMail } from './mailer.js';
import { pdfReport } from './pdf.js';
import { permissionsFor, PERMISSIONS } from './permissions.js';
import { isEnabled } from './flags.js';
import { reportCsv, salesReport, taxReport } from './routes/reports.js';

const money = (c) => (c == null ? '' : (c / 100).toFixed(2));
const LINE_COLS = [['qty', 'Qty', 'n'], ['gross_cents', 'Gross', 'm'], ['discount_cents', 'Discounts', 'm'], ['tax_cents', 'Tax', 'm'],
  ['net_cents', 'Net sales', 'm'], ['profit_cents', 'Profit', 'm'], ['margin_pct', 'Margin %', 'p']];
const SALE_COLS = [['transactions', 'Sales', 'n'], ['refunds', 'Refunds', 'n'], ['gross_cents', 'Gross', 'm'], ['discount_cents', 'Discounts', 'm'],
  ['tax_cents', 'Tax', 'm'], ['net_cents', 'Net sales', 'm']];

export const REPORTS = {
  sales_by_day: { label: 'Sales by day', group: 'day', first: 'Day', cols: SALE_COLS },
  sales_by_product: { label: 'Sales by product', group: 'product', first: 'Product', cols: LINE_COLS },
  sales_by_category: { label: 'Sales by category', group: 'category', first: 'Category', cols: LINE_COLS },
  sales_by_store: { label: 'Sales by store', group: 'store', first: 'Store', cols: SALE_COLS },
  sales_by_cashier: { label: 'Sales by cashier', group: 'cashier', first: 'Cashier', cols: SALE_COLS },
  sales_by_payment: { label: 'Takings by payment method', group: 'payment', first: 'Method', cols: [['transactions', 'Sales', 'n'], ['net_cents', 'Taken', 'm']] },
  tax: { label: 'Tax collected', first: 'Tax', cols: [['rate_pct', 'Rate %', 'p'], ['taxable_cents', 'Taxable', 'm'], ['tax_cents', 'Tax', 'm'], ['gross_cents', 'Gross', 'm']] },
};
const FREQ = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };

/** The period just ended, as local dates, for a run at `at`. */
export async function periodFor(client, frequency, timezone, at = new Date()) {
  return (await client.query(
    `WITH d AS (SELECT ($1::timestamptz AT TIME ZONE $2)::date AS today)
     SELECT (CASE $3 WHEN 'daily' THEN today - 1 WHEN 'weekly' THEN today - 7
                     ELSE (date_trunc('month', today) - interval '1 month')::date END)::text AS "from",
            (CASE $3 WHEN 'monthly' THEN (date_trunc('month', today) - interval '1 day')::date ELSE today - 1 END)::text AS "to"
       FROM d`, [at, timezone, frequency])).rows[0];
}

/** Builds the attachment for one schedule over one period, in the tenant's transaction. */
export async function buildReport(client, s, period) {
  const def = REPORTS[s.report];
  const tenant = (await client.query('SELECT name, currency FROM tenants')).rows[0];
  const store = s.store_id ? (await client.query('SELECT name FROM stores WHERE id = $1', [s.store_id])).rows[0]?.name : null;
  const args = { from: period.from, to: period.to, storeId: s.store_id || null };
  const rows = def.group ? await salesReport(client, { ...args, group: def.group }) : await taxReport(client, args);
  const moneyKeys = def.cols.filter((c) => c[2] === 'm').map((c) => c[0]);
  const totals = Object.fromEntries(moneyKeys.map((k) => [k, rows.reduce((t, r) => t + (r[k] || 0), 0)]));
  const net = totals.net_cents ?? totals.tax_cents ?? 0;
  const when = period.from === period.to ? period.from : `${period.from} to ${period.to}`;
  const title = `${def.label}: ${tenant.name}`;
  const base = `${s.report.replace(/_/g, '-')}-${period.from}${period.from === period.to ? '' : `-to-${period.to}`}`;
  let attachment;
  if (s.format === 'csv') {
    attachment = { filename: `${base}.csv`, contentType: 'text/csv', content: reportCsv(rows) };
  } else {
    const fmt = (v, kind) => (kind === 'm' ? money(v) : kind === 'p' ? (v == null ? '' : String(v)) : String(v ?? ''));
    const table = rows.map((r) => ({ label: r.label, ...Object.fromEntries(def.cols.map(([k, , kind]) => [k, fmt(r[k], kind)])) }));
    if (rows.length > 1) {
      table.push({ _total: true, label: 'Total', ...Object.fromEntries(def.cols.map(([k, , kind]) => [k, kind === 'm' ? money(totals[k]) : ''])) });
    }
    attachment = {
      filename: `${base}.pdf`, contentType: 'application/pdf',
      content: pdfReport({
        title,
        lines: [`${FREQ[s.frequency]} report for ${when}${store ? ` · ${store}` : ' · all stores'}`, `Amounts in ${tenant.currency}.`],
        columns: [{ key: 'label', label: def.first }, ...def.cols.map(([k, label, kind]) => ({ key: k, label, align: kind === 'm' || kind === 'n' || kind === 'p' ? 'right' : 'left' }))],
        rows: table,
        footer: `TillCloud · ${tenant.name} · generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`,
      }),
    };
  }
  return { attachment, rows: rows.length, net, currency: tenant.currency, title, when, store };
}

const unsubscribeUrl = (token) => `${config.appUrl}/api/report-unsubscribe/${token}`;

/** Builds and emails one schedule. */
export async function deliver(s, { at = new Date() } = {}) {
  const period = await withAdmin((c) => periodFor(c, s.frequency, s.timezone, at));
  const r = await withTenant(s.tenant_id, (c) => buildReport(c, s, period));
  const link = unsubscribeUrl(s.unsubscribe_token);
  await sendMail({
    to: s.email,
    subject: `${REPORTS[s.report].label} for ${r.when}: ${s.business}`,
    text: `Hi ${s.full_name},\n\nYour ${FREQ[s.frequency].toLowerCase()} ${REPORTS[s.report].label.toLowerCase()} for ${s.business}`
      + `${r.store ? ` (${r.store})` : ''}, ${r.when}, is attached as ${s.format.toUpperCase()}.\n`
      + `${s.report === 'tax' ? 'Tax collected' : 'Net'}: ${r.currency} ${money(r.net)} across ${r.rows} line${r.rows === 1 ? '' : 's'}.\n\n`
      + `Manage your report emails in Reports → Scheduled emails: ${config.appUrl}/#/reports\n`
      + `Stop receiving this email: ${link}\n`,
    attachments: [r.attachment],
    headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  });
  return { period, ...r };
}

const DUE = `SELECT rs.*, t.timezone, t.name AS business, u.email, u.full_name, m.role, r.permissions AS custom_permissions,
                    m.active AS member_active, t.status, t.closed_at
               FROM report_schedules rs JOIN tenants t ON t.id = rs.tenant_id JOIN memberships m ON m.id = rs.member_id
               JOIN users u ON u.id = m.user_id LEFT JOIN roles r ON r.id = m.role_id`;

/** Loads one schedule with everything needed to send it (privileged). */
export async function loadSchedule(id) {
  return (await adminPool.query(`${DUE} WHERE rs.id = $1`, [id])).rows[0];
}

/** Every 5 minutes: sends due schedules (all businesses) and moves them on. */
export async function runScheduledReports(now = new Date()) {
  const due = await withAdmin(async (c) => {
    // Claim and move each schedule on before sending, so two instances never send twice.
    const rows = (await c.query(`${DUE} WHERE rs.active AND rs.next_run_at <= $1 FOR UPDATE OF rs SKIP LOCKED`, [now])).rows;
    for (const s of rows) {
      await c.query('UPDATE report_schedules SET next_run_at = next_report_run(frequency, weekday, day_of_month, hour, $2, $3) WHERE id = $1',
        [s.id, s.timezone, now]);
    }
    return rows;
  });
  const out = { sent: 0, skipped: 0, failed: 0 };
  for (const s of due) {
    const perms = s.role === 'custom' ? (s.custom_permissions || []).filter((p) => PERMISSIONS[p]) : permissionsFor(s.role);
    let skip = '';
    if (!s.member_active) skip = 'The recipient no longer works here';
    else if (!perms.includes('reports.view')) skip = 'The recipient can no longer see reports';
    else if (s.status !== 'active' || s.closed_at) skip = 'The business is not active';
    else if (!(await isEnabled(s.tenant_id, 'scheduled_reports'))) skip = 'Scheduled reports are not available for this business';
    if (skip) {
      await adminPool.query('UPDATE report_schedules SET last_error = $2 WHERE id = $1', [s.id, skip]);
      out.skipped++;
      continue;
    }
    try {
      await deliver(s, { at: now });
      await adminPool.query("UPDATE report_schedules SET last_sent_at = $2, last_error = '' WHERE id = $1", [s.id, now]);
      out.sent++;
    } catch (err) {
      console.error('[reports] scheduled email failed', err);
      await adminPool.query('UPDATE report_schedules SET last_error = $2 WHERE id = $1', [s.id, String(err.message).slice(0, 300)]);
      out.failed++;
    }
  }
  return out;
}
