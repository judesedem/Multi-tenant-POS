// US-1003: accounting export (Settings → Accounting). Map the daily sales
// journal to the chart of accounts, connect Xero or QuickBooks (simulated),
// post days by hand or automatically, or download the journal as CSV.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { audit, badRequest, date, int, str, tx, uuid } from '../http.js';
import { ACCOUNT_LABELS, DEFAULT_ACCOUNTS, accountsFor, buildJournal, dayStatuses, postDay } from '../accounting.js';
import { reportCsv } from './reports.js';

const router = Router();
router.use(requirePermission('settings.manage'));

const PROVIDERS = { xero: 'Xero', quickbooks: 'QuickBooks Online' };

function range(req, maxDays = 62) {
  const today = new Date().toISOString().slice(0, 10);
  const to = date(req.query.to ?? req.body?.to, today);
  const from = date(req.query.from ?? req.body?.from, new Date(Date.parse(to) - 13 * 86_400_000).toISOString().slice(0, 10));
  if (from > to) throw badRequest('"From" must be on or before "to"');
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= maxDays) throw badRequest(`Choose at most ${maxDays} days`);
  return { from, to };
}

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => {
    const s = (await c.query('SELECT * FROM accounting_settings')).rows[0] || {};
    const categories = (await c.query('SELECT id, name FROM categories ORDER BY sort_order, name')).rows;
    return {
      provider: s.provider || null, provider_name: PROVIDERS[s.provider] || null, external_org: s.external_org || '', connected_at: s.connected_at || null,
      auto_post: Boolean(s.auto_post), posting_hour: s.posting_hour ?? 2,
      accounts: accountsFor(s), labels: ACCOUNT_LABELS, category_accounts: s.category_accounts || {}, categories,
      providers: Object.entries(PROVIDERS).map(([key, name]) => ({ key, name })),
    };
  }));
});

const code = (v, field) => {
  const s = str(v, { field, max: 20, required: true });
  if (!/^[A-Za-z0-9.\-/]+$/.test(s)) throw badRequest(`${field}: use letters, digits, dots, dashes or slashes`);
  return s;
};

// Saves only the fields sent, so turning on automatic posting keeps the mapping.
router.put('/', async (req, res) => {
  const b = req.body || {};
  let accounts = null;
  if (b.accounts) {
    accounts = {};
    for (const k of Object.keys(DEFAULT_ACCOUNTS)) {
      const a = b.accounts[k];
      if (a) accounts[k] = { code: code(a.code, `${ACCOUNT_LABELS[k]} code`), name: str(a.name, { field: `${ACCOUNT_LABELS[k]} name`, max: 80, required: true }) };
    }
  }
  let categoryAccounts = null;
  if (b.category_accounts) {
    categoryAccounts = {};
    for (const [id, a] of Object.entries(b.category_accounts)) {
      if (!a?.code) continue;
      categoryAccounts[uuid(id, 'category')] = { code: code(a.code, 'Category account code'), name: str(a.name, { field: 'Category account name', max: 80 }) || 'Sales' };
    }
  }
  const hour = b.posting_hour == null ? null : int(b.posting_hour, { field: 'Posting hour', min: 0, max: 23 });
  const auto = b.auto_post == null ? null : Boolean(b.auto_post);
  await tx(req, async (c) => {
    await c.query(
      `INSERT INTO accounting_settings (tenant_id, accounts, category_accounts, auto_post, posting_hour, updated_at)
       VALUES (current_tenant_id(), coalesce($1::jsonb, '{}'), coalesce($2::jsonb, '{}'), coalesce($3::boolean, false), coalesce($4::int, 2), now())
       ON CONFLICT (tenant_id) DO UPDATE SET accounts = coalesce($1::jsonb, accounting_settings.accounts),
              category_accounts = coalesce($2::jsonb, accounting_settings.category_accounts), auto_post = coalesce($3::boolean, accounting_settings.auto_post),
              posting_hour = coalesce($4::int, accounting_settings.posting_hour), updated_at = now()`,
      [accounts, categoryAccounts, auto, hour]);
    await audit(c, req, 'accounting.settings_updated', 'accounting', '', { auto_post: auto, mapped: accounts ? Object.keys(accounts).length : undefined,
      categories: categoryAccounts ? Object.keys(categoryAccounts).length : undefined });
  });
  res.json({ saved: true });
});

// Connecting is an OAuth hand-off in real life; here it is simulated and immediate.
router.post('/connect', async (req, res) => {
  const provider = req.body?.provider;
  if (!PROVIDERS[provider]) throw badRequest('Choose Xero or QuickBooks');
  const out = await tx(req, async (c) => {
    const t = (await c.query('SELECT name FROM tenants')).rows[0];
    const org = `${t.name} (${PROVIDERS[provider]} ${crypto.randomBytes(3).toString('hex')})`;
    await c.query(
      `INSERT INTO accounting_settings (tenant_id, provider, external_org, connected_at) VALUES (current_tenant_id(), $1, $2, now())
       ON CONFLICT (tenant_id) DO UPDATE SET provider = $1, external_org = $2, connected_at = now(), updated_at = now()`, [provider, org]);
    await audit(c, req, 'accounting.connected', 'accounting', '', { provider, org });
    return { provider, external_org: org };
  });
  res.json(out);
});

router.post('/disconnect', async (req, res) => {
  await tx(req, async (c) => {
    await c.query("UPDATE accounting_settings SET provider = NULL, external_org = '', connected_at = NULL, auto_post = false, updated_at = now()");
    await audit(c, req, 'accounting.disconnected', 'accounting', '', {});
  });
  res.status(204).end();
});

// Days in a range with their posting state.
router.get('/days', async (req, res) => {
  const r = range(req);
  res.json(await tx(req, (c) => dayStatuses(c, r)));
});

// One store's journal for one day, as it would be posted now.
router.get('/journal', async (req, res) => {
  const day = date(req.query.date, null);
  if (!day) throw badRequest('Choose a date');
  const storeId = uuid(req.query.store_id, 'store_id');
  res.json(await tx(req, (c) => buildJournal(c, { storeId, date: day })));
});

// Posts every store's days in a range. Safe to repeat: posted days are skipped,
// changed days post a correction, failed postings are retried as they were.
router.post('/post', async (req, res) => {
  const r = range(req, 32);
  const todo = await tx(req, async (c) => {
    if (!(await c.query('SELECT 1 FROM accounting_settings WHERE provider IS NOT NULL')).rowCount) throw badRequest('Connect Xero or QuickBooks first');
    return (await dayStatuses(c, r)).filter((d) => d.status !== 'posted');
  });
  const results = [];
  for (const d of todo) {
    results.push({ date: d.date, store_name: d.store_name,
      ...(await postDay(req.auth.tenantId, { storeId: d.store_id, date: d.date, memberId: req.auth.memberId })) });
  }
  await tx(req, (c) => audit(c, req, 'accounting.posted', 'accounting', '', { from: r.from, to: r.to,
    posted: results.filter((x) => x.status === 'posted').length, failed: results.filter((x) => x.status === 'failed').length }));
  res.json({ results });
});

// The journal as CSV, for importing by hand into any accounting package.
router.get('/export', async (req, res) => {
  const r = range(req, 93);
  const rows = await tx(req, async (c) => {
    const stores = (await c.query('SELECT id FROM stores ORDER BY name')).rows;
    const days = (await c.query(`SELECT d::date::text AS d FROM generate_series($1::date, $2::date, '1 day') d ORDER BY d`, [r.from, r.to])).rows;
    const out = [];
    for (const { d } of days) {
      for (const s of stores) {
        const j = await buildJournal(c, { storeId: s.id, date: d });
        const ref = `TC-${d.replace(/-/g, '')}-${s.id.replace(/-/g, '').slice(0, 6)}`;
        for (const l of j.lines) {
          out.push({ date: d, reference: ref, store: j.store_name, account_code: l.account_code, account_name: l.account_name,
            description: l.description, debit: l.debit_cents ? (l.debit_cents / 100).toFixed(2) : '', credit: l.credit_cents ? (l.credit_cents / 100).toFixed(2) : '' });
        }
      }
    }
    return out;
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="sales-journal-${r.from}-to-${r.to}.csv"`);
  res.send(reportCsv(rows.length ? rows : [{ date: '', reference: '', store: '', account_code: '', account_name: '', description: '', debit: '', credit: '' }]));
});

export default router;
