// Internal console for the team running the platform (US-105, US-1301).
// Uses the privileged pool because it deliberately looks across tenants.
import { Router } from 'express';
import { adminPool } from '../db.js';
import { requirePlatformAdmin } from '../auth.js';
import { tenantHealth, tenantDetail } from '../observability.js';
import { stats as limitStats } from '../tenantLimits.js';
import { config } from '../config.js';
import { secretSources } from '../secrets.js';
import { keyId } from '../backupCrypto.js';
import { HttpError, badRequest, notFound, str, uuid } from '../http.js';
import { parseSchedule, retrySchedule, runDunning } from '../billing.js';
import { computeMetrics, metricsSummary, reconciliation } from '../metrics.js';
import { endImpersonation, listImpersonations, startImpersonation } from '../impersonation.js';
import { invalidateFlags, resolve } from '../flags.js';

const router = Router();
router.use(requirePlatformAdmin);

// US-1301: ?q= finds a business by name, business ID, custom domain or any staff email.
router.get('/tenants', async (req, res) => {
  const q = str(req.query.q, { field: 'Search', max: 100 }).replace(/[\\%_]/g, '\\$&');
  const { rows } = await adminPool.query(`
    SELECT t.id, t.slug, t.name, t.business_type, t.currency, t.status, t.plan_code, t.subscription_status,
           t.trial_ends_at, t.created_at, t.closed_at, t.deletion_due_at, t.region_code,
           (SELECT max(b.created_at) FROM tenant_backups b WHERE b.tenant_id = t.id AND b.status = 'completed') AS last_backup_at,
           (SELECT count(*)::int FROM stores s WHERE s.tenant_id = t.id AND s.active) AS stores,
           (SELECT count(*)::int FROM registers r WHERE r.tenant_id = t.id AND r.active) AS registers,
           (SELECT count(*)::int FROM memberships m WHERE m.tenant_id = t.id AND m.active) AS users,
           (SELECT count(*)::int FROM sales s WHERE s.tenant_id = t.id AND s.sold_at > now() - interval '30 days') AS sales_30d,
           (SELECT max(s.created_at) FROM sales s WHERE s.tenant_id = t.id) AS last_sale_at,
           (SELECT max(x.created_at) FROM sessions x WHERE x.tenant_id = t.id AND x.method <> 'impersonation') AS last_login_at,
           (SELECT max(r.last_seen_at) FROM registers r WHERE r.tenant_id = t.id) AS last_sync_at,
           (SELECT coalesce(sum(r.queued_sales), 0)::int FROM registers r WHERE r.tenant_id = t.id AND r.active) AS queued_sales,
           (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
             WHERE m.tenant_id = t.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) AS owner_email
      FROM tenants t
     WHERE $1 = '' OR t.name ILIKE '%' || $1 || '%' OR t.slug ILIKE '%' || $1 || '%'
        OR EXISTS (SELECT 1 FROM custom_domains d WHERE d.tenant_id = t.id AND d.domain ILIKE '%' || $1 || '%')
        OR EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                    WHERE m.tenant_id = t.id AND u.email ILIKE '%' || $1 || '%')
     ORDER BY t.created_at`, [q]);
  const totals = (await adminPool.query(`
    SELECT count(*)::int AS tenants,
           count(*) FILTER (WHERE status = 'active')::int AS active,
           count(*) FILTER (WHERE subscription_status = 'trialing')::int AS trialing,
           coalesce(sum(p.price_cents) FILTER (WHERE t.subscription_status = 'active' AND t.status = 'active'), 0)::int AS mrr_cents
      FROM tenants t JOIN plans p ON p.code = t.plan_code`)).rows[0];
  res.json({ tenants: rows, totals });
});

// US-104: support can change a currency that sales have locked. Recorded amounts are not converted.
router.post('/tenants/:id/currency', async (req, res) => {
  const id = uuid(req.params.id);
  const currency = str(req.body?.currency, { field: 'Currency', required: true }).toUpperCase();
  const reason = str(req.body?.reason, { field: 'Reason', max: 200, required: true });
  if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('Currency must be a 3-letter ISO code');
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const old = (await client.query('SELECT currency FROM tenants WHERE id = $1 FOR NO KEY UPDATE', [id])).rows[0];
    if (!old) throw notFound('Business not found');
    await client.query('UPDATE tenants SET currency = $1 WHERE id = $2', [currency, id]);
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, $2, 'tenant.currency_overridden', 'tenant', $3, $4)`,
      [id, `${req.auth.name} (TillCloud support)`, id, { from: old.currency, to: currency, reason }]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  res.json({ currency });
});

async function setStatus(req, res, status) {
  const id = uuid(req.params.id);
  const reason = str(req.body?.reason, { field: 'Reason', max: 200 }) || 'not given';
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query('UPDATE tenants SET status = $1 WHERE id = $2 RETURNING id, slug, status', [status, id])).rows[0];
    if (!row) throw notFound('Tenant not found');
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, $2, $3, 'tenant', $5, $4)`,
      [id, `Platform: ${req.auth.name}`, `tenant.${status === 'active' ? 'reactivated' : 'suspended'}`, { reason }, String(id)]);
    await client.query('COMMIT');
    res.json(row);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------- dunning (US-1105)

router.get('/dunning', async (_req, res) => {
  const invoices = (await adminPool.query(`
    SELECT i.id, i.amount_cents, i.status, i.attempts, i.next_retry_at, i.last_error, i.created_at, i.plan_code,
           t.id AS tenant_id, t.name AS tenant_name, t.slug, t.status AS tenant_status, t.past_due_since
      FROM subscription_invoices i JOIN tenants t ON t.id = i.tenant_id
     WHERE i.status = 'failed' OR (i.status = 'uncollectible' AND i.created_at > now() - interval '90 days')
     ORDER BY i.status, i.next_retry_at NULLS LAST`)).rows;
  const recovered = (await adminPool.query(`
    SELECT count(*)::int AS n, coalesce(sum(amount_cents), 0)::int AS cents FROM subscription_invoices
     WHERE status = 'paid' AND attempts > 1 AND paid_at > now() - interval '30 days'`)).rows[0];
  res.json({ retry_days: await retrySchedule(), invoices, recovered_30d: recovered });
});

router.put('/dunning', async (req, res) => {
  const days = parseSchedule(req.body?.retry_days);
  await adminPool.query('UPDATE platform_settings SET dunning_retry_days = $1, updated_at = now(), updated_by = $2', [days, req.auth.name]);
  res.json({ retry_days: days });
});

// Retries one failed charge now.
router.post('/invoices/:id/retry', async (req, res) => {
  const id = uuid(req.params.id);
  const r = await runDunning(new Date(), { invoiceId: id });
  if (!r.recovered && !r.retrying && !r.suspended) throw notFound('No failed invoice for an active business with that id');
  res.json(r);
});

// ---------------------------------------------------------------- SaaS metrics (US-1106)

const span = (v, def) => Math.min(365, Math.max(7, Number.parseInt(v, 10) || def));

router.get('/metrics', async (req, res) => {
  res.json(await metricsSummary(span(req.query.days, 90)));
});

// Recomputes the last 180 days now (normally done by the hourly job).
router.post('/metrics/refresh', async (_req, res) => {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 179 * 86_400_000).toISOString().slice(0, 10);
  res.json({ days: await computeMetrics(from, to) });
});

router.get('/reconciliation', async (req, res) => {
  res.json(await reconciliation(span(req.query.days, 30)));
});

// ---------------------------------------------------------------- impersonation (US-1302)

router.get('/tenants/:id/members', async (req, res) => {
  const id = uuid(req.params.id);
  res.json((await adminPool.query(
    `SELECT m.id, u.full_name AS name, u.email, coalesce(r.name, m.role) AS role FROM memberships m
       JOIN users u ON u.id = m.user_id LEFT JOIN roles r ON r.id = m.role_id
      WHERE m.tenant_id = $1 AND m.active ORDER BY m.role = 'owner' DESC, u.full_name`, [id])).rows);
});

router.get('/impersonations', async (_req, res) => {
  res.json(await listImpersonations());
});

router.post('/impersonations', async (req, res) => {
  const b = req.body || {};
  res.status(201).json(await startImpersonation(req, { tenantId: uuid(b.tenant_id, 'tenant_id'), memberId: uuid(b.member_id, 'member_id'),
    reason: b.reason, minutes: b.minutes }));
});

router.get('/impersonations/:id/actions', async (req, res) => {
  const id = uuid(req.params.id);
  res.json((await adminPool.query(
    'SELECT method, path, status, at FROM impersonation_actions WHERE impersonation_id = $1 ORDER BY at, id', [id])).rows);
});

router.post('/impersonations/:id/end', async (req, res) => {
  const imp = await endImpersonation(uuid(req.params.id), 'ended by platform team', `${req.auth.name} (TillCloud support)`);
  if (!imp) throw notFound('No active impersonation with that id');
  res.json({ ended: true });
});

// ---------------------------------------------------------------- feature flags (US-1304)

router.get('/flags', async (_req, res) => {
  const [flags, overrides, plans, tenants] = await Promise.all([
    adminPool.query('SELECT * FROM feature_flags ORDER BY key'),
    adminPool.query(`SELECT o.*, t.name AS tenant_name, t.slug FROM feature_flag_overrides o JOIN tenants t ON t.id = o.tenant_id
                      ORDER BY o.flag_key, t.name`),
    adminPool.query('SELECT code, name FROM plans ORDER BY sort_order'),
    adminPool.query('SELECT id, name, slug, plan_code FROM tenants ORDER BY name'),
  ]);
  // Where each flag ends up for each business, and why.
  const ov = new Map(overrides.rows.map((o) => [`${o.flag_key}:${o.tenant_id}`, o.enabled]));
  res.json({
    flags: flags.rows.map((f) => ({ ...f, overrides: overrides.rows.filter((o) => o.flag_key === f.key),
      enabled_for: tenants.rows.filter((t) => resolve(f, t.plan_code, ov.get(`${f.key}:${t.id}`)).enabled).length })),
    plans: plans.rows, tenants: tenants.rows, total_tenants: tenants.rows.length,
  });
});

const flagKey = (v) => {
  const k = String(v || '');
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(k)) throw badRequest('Flag keys are lower case letters, digits and _');
  return k;
};
async function planCodes(raw) {
  const codes = [...new Set(Array.isArray(raw) ? raw : [])].map(String);
  const known = new Set((await adminPool.query('SELECT code FROM plans')).rows.map((r) => r.code));
  const bad = codes.find((c) => !known.has(c));
  if (bad) throw badRequest(`Unknown plan "${bad}"`);
  return codes;
}

router.post('/flags', async (req, res) => {
  const key = flagKey(req.body?.key);
  const r = await adminPool.query(
    `INSERT INTO feature_flags (key, description, default_enabled, plan_codes, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (key) DO NOTHING RETURNING *`,
    [key, str(req.body?.description, { field: 'Description', max: 300 }), req.body?.default_enabled === true, await planCodes(req.body?.plan_codes), req.auth.name]);
  if (!r.rowCount) throw new HttpError(409, 'A flag with that key already exists');
  invalidateFlags();
  res.status(201).json(r.rows[0]);
});

router.put('/flags/:key', async (req, res) => {
  const key = flagKey(req.params.key);
  const b = req.body || {};
  const r = await adminPool.query(
    `UPDATE feature_flags SET default_enabled = coalesce($2, default_enabled), plan_codes = coalesce($3, plan_codes),
            description = coalesce($4, description), updated_at = now(), updated_by = $5 WHERE key = $1 RETURNING *`,
    [key, typeof b.default_enabled === 'boolean' ? b.default_enabled : null, b.plan_codes === undefined ? null : await planCodes(b.plan_codes),
      b.description === undefined ? null : str(b.description, { field: 'Description', max: 300 }), req.auth.name]);
  if (!r.rowCount) throw notFound('Flag not found');
  invalidateFlags();
  res.json(r.rows[0]);
});

router.delete('/flags/:key', async (req, res) => {
  const r = await adminPool.query('DELETE FROM feature_flags WHERE key = $1', [flagKey(req.params.key)]);
  if (!r.rowCount) throw notFound('Flag not found');
  invalidateFlags();
  res.status(204).end();
});

// Turn a flag on or off for one business, whatever its plan or the default.
router.put('/flags/:key/tenants/:tenantId', async (req, res) => {
  const key = flagKey(req.params.key);
  const tenantId = uuid(req.params.tenantId);
  if (typeof req.body?.enabled !== 'boolean') throw badRequest('enabled must be true or false');
  const note = str(req.body?.note, { field: 'Note', max: 200 });
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `INSERT INTO feature_flag_overrides (flag_key, tenant_id, enabled, note, set_by) SELECT $1, $2, $3, $4, $5
        WHERE EXISTS (SELECT 1 FROM feature_flags WHERE key = $1) AND EXISTS (SELECT 1 FROM tenants WHERE id = $2)
       ON CONFLICT (flag_key, tenant_id) DO UPDATE SET enabled = EXCLUDED.enabled, note = EXCLUDED.note, set_by = EXCLUDED.set_by, set_at = now()`,
      [key, tenantId, req.body.enabled, note, req.auth.name]);
    if (!r.rowCount) throw notFound('Flag or business not found');
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details) VALUES ($1, $2, 'feature.set', 'feature', $3, $4)`,
      [tenantId, `Platform: ${req.auth.name}`, key, { enabled: req.body.enabled, note }]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  invalidateFlags();
  res.json({ flag_key: key, tenant_id: tenantId, enabled: req.body.enabled });
});

router.delete('/flags/:key/tenants/:tenantId', async (req, res) => {
  const r = await adminPool.query('DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2',
    [flagKey(req.params.key), uuid(req.params.tenantId)]);
  if (!r.rowCount) throw notFound('No override for that business');
  invalidateFlags();
  res.status(204).end();
});

router.post('/tenants/:id/suspend', (req, res) => setStatus(req, res, 'suspended'));
router.post('/tenants/:id/reactivate', (req, res) => setStatus(req, res, 'active'));

// ---------------------------------------------------------------- US-1305 help centre articles

const HELP_CONTEXTS = ['pos', 'shift', 'sales', 'products', 'inventory', 'stock-counts', 'stock-transfers', 'purchasing', 'customers', 'campaigns',
  'reports', 'analytics', 'staff', 'settings', 'tables', 'kitchen', 'registers'];

function helpFields(b) {
  const slug = String(b.slug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,80}$/.test(slug)) throw badRequest('Slug: lower-case letters, digits and dashes');
  const contexts = (Array.isArray(b.contexts) ? b.contexts : []).filter((c) => HELP_CONTEXTS.includes(c));
  return { slug, title: str(b.title, { field: 'Title', required: true, max: 120 }), summary: str(b.summary, { field: 'Summary', max: 240 }),
    body: str(b.body, { field: 'Article', required: true, max: 20000 }), contexts, published: b.published !== false };
}

router.get('/help', async (_req, res) => {
  res.json({ contexts: HELP_CONTEXTS, articles: (await adminPool.query(
    `SELECT slug, title, summary, body, contexts, published, views, helpful_yes, helpful_no, updated_at, updated_by
       FROM help_articles ORDER BY title`)).rows });
});

router.post('/help', async (req, res) => {
  const f = helpFields(req.body || {});
  try {
    const r = (await adminPool.query(
      `INSERT INTO help_articles (slug, title, summary, body, contexts, published, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING slug`,
      [f.slug, f.title, f.summary, f.body, f.contexts, f.published, req.auth.name])).rows[0];
    res.status(201).json(r);
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'An article with that slug exists');
    throw err;
  }
});

router.put('/help/:slug', async (req, res) => {
  const f = helpFields({ ...req.body, slug: req.body?.slug || req.params.slug });
  try {
    const r = await adminPool.query(
      `UPDATE help_articles SET slug = $2, title = $3, summary = $4, body = $5, contexts = $6, published = $7, updated_by = $8, updated_at = now()
        WHERE slug = $1`, [req.params.slug, f.slug, f.title, f.summary, f.body, f.contexts, f.published, req.auth.name]);
    if (!r.rowCount) throw notFound('Article not found');
  } catch (err) {
    if (err.code === '23505') throw new HttpError(409, 'An article with that slug exists');
    throw err;
  }
  res.json({ slug: f.slug });
});

router.delete('/help/:slug', async (req, res) => {
  const r = await adminPool.query('DELETE FROM help_articles WHERE slug = $1', [req.params.slug]);
  if (!r.rowCount) throw notFound('Article not found');
  res.status(204).end();
});

// ---------------------------------------------------------------- compliance (US-1204, US-1203)

// How often each must be done, in days.
export const COMPLIANCE = {
  pci_saq_a: { name: 'PCI DSS SAQ A self-assessment', every_days: 365 },
  restore_test: { name: 'Backup restore test', every_days: 92 },
  penetration_test: { name: 'Penetration test', every_days: 365 },
};
export async function complianceStatus() {
  const rows = (await adminPool.query('SELECT * FROM compliance_attestations ORDER BY completed_at DESC, created_at DESC')).rows;
  return Object.entries(COMPLIANCE).map(([kind, c]) => {
    const last = rows.find((r) => r.kind === kind && r.result === 'passed') || null;
    const age = last ? Math.floor((Date.now() - Date.parse(last.completed_at)) / 86_400_000) : null;
    return { kind, ...c, last, overdue: age === null || age > c.every_days,
      due_on: last ? new Date(Date.parse(last.completed_at) + c.every_days * 86_400_000).toISOString().slice(0, 10) : null,
      history: rows.filter((r) => r.kind === kind).slice(0, 10) };
  });
}
router.get('/compliance', async (_req, res) => res.json(await complianceStatus()));
router.post('/compliance', async (req, res) => {
  const b = req.body || {};
  if (!COMPLIANCE[b.kind]) throw badRequest(`kind must be one of ${Object.keys(COMPLIANCE).join(', ')}`);
  const when = b.completed_at ? String(b.completed_at) : new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(when) || Date.parse(when) > Date.now()) throw badRequest('completed_at must be a date, not in the future');
  const row = (await adminPool.query(
    `INSERT INTO compliance_attestations (kind, completed_at, completed_by, result, evidence_url, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [b.kind, when, req.auth.name, b.result === 'failed' ? 'failed' : 'passed', String(b.evidence_url || '').slice(0, 500), String(b.notes || '').slice(0, 2000)])).rows[0];
  res.status(201).json(row);
});

// ---------------------------------------------------------------- encryption (US-1202)

/** What is encrypted, and how: checked live, not taken from configuration alone. */
export async function securityStatus() {
  const db = (await adminPool.query('SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0] || {};
  const b = (await adminPool.query(
    `SELECT count(*) FILTER (WHERE status = 'completed' AND encryption IS NULL)::int AS unencrypted,
            count(*) FILTER (WHERE status = 'completed' AND encryption IS NOT NULL)::int AS encrypted
       FROM tenant_backups`)).rows[0];
  const status = {
    transport: { https_enforced: config.forceHttps, behind_tls_proxy: config.trustProxy, hsts: config.trustProxy, minimum_tls: 'TLSv1.2' },
    database: { ssl_mode: config.db.sslMode, encrypted: Boolean(db.ssl), tls_version: db.version || null, cipher: db.cipher || null },
    backups: { algorithm: 'aes-256-gcm (envelope)', master_key_id: keyId(), master_key_from_vault: Boolean(config.backupKey), ...b },
    secrets: { ...secretSources },
  };
  const warnings = [];
  if (!status.transport.https_enforced) warnings.push('HTTPS is not enforced (FORCE_HTTPS)');
  if (!status.database.encrypted) warnings.push('The database connection is not encrypted (DB_SSL)');
  else if (config.db.sslMode !== 'verify-full') warnings.push("The database server's certificate is not verified (DB_SSL=verify-full)");
  if (!status.backups.master_key_from_vault) warnings.push('The backup key is derived, not held in the vault (BACKUP_ENCRYPTION_KEY_FILE)');
  if (b.unencrypted) warnings.push(`${b.unencrypted} backup(s) taken before encryption are still kept`);
  const fromEnv = Object.entries(secretSources).filter(([, v]) => v !== 'file').map(([k]) => k);
  if (fromEnv.length) warnings.push(`Secrets from environment variables, not the vault: ${fromEnv.join(', ')}`);
  return { ...status, warnings };
}
router.get('/security', async (_req, res) => res.json(await securityStatus()));

// ---------------------------------------------------------------- point-in-time recovery (US-1203)

/** The window the database can be restored to, and whether archiving and base backups keep it at 7 days. */
export async function pitrStatus() {
  const q = async (sql) => (await adminPool.query(sql)).rows;
  const [settings] = await q(`SELECT current_setting('archive_mode') AS archive_mode, current_setting('archive_timeout') AS archive_timeout,
    current_setting('wal_level') AS wal_level`);
  const [arch] = await q(`SELECT archived_count::int, last_archived_wal, last_archived_time, failed_count::int, last_failed_wal, last_failed_time, stats_reset
    FROM pg_stat_archiver`);
  const backups = await q(`SELECT label, started_at, finished_at, size_bytes FROM pitr_base_backups WHERE deleted_at IS NULL ORDER BY finished_at DESC`);
  const oldest = backups.at(-1)?.finished_at || null;
  const to = arch.last_archived_time || null;
  const windowDays = oldest && to ? Math.max(0, (Date.parse(to) - Date.parse(oldest)) / 86_400_000) : 0;
  const restore = (await complianceStatus()).find((c) => c.kind === 'restore_test');
  const alerts = [];
  if (settings.archive_mode !== 'on') alerts.push('WAL archiving is off: point-in-time recovery is not possible');
  if (arch.failed_count && (!arch.last_archived_time || Date.parse(arch.last_failed_time) > Date.parse(arch.last_archived_time))) {
    alerts.push(`WAL archiving is failing (last failure ${new Date(arch.last_failed_time).toISOString()})`);
  }
  if (!backups.length) alerts.push('No base backup yet');
  else if (Date.now() - Date.parse(backups[0].finished_at) > 26 * 3_600_000) alerts.push('No base backup in the last 26 hours');
  const runningDays = backups.length ? (Date.now() - Date.parse(backups.at(-1).started_at)) / 86_400_000 : 0;
  if (backups.length && windowDays < 7 && runningDays >= 7) alerts.push(`The recovery window is ${windowDays.toFixed(1)} days, under 7`);
  if (restore.overdue) alerts.push('The quarterly restore test is overdue');
  return { settings, archiver: arch, base_backups: backups, window: { from: oldest, to, days: Number(windowDays.toFixed(2)), target_days: 7 },
    restore_test: { last: restore.last, overdue: restore.overdue, due_on: restore.due_on }, alerts };
}
router.get('/pitr', async (_req, res) => res.json(await pitrStatus()));

// ---------------------------------------------------------------- health (US-1303)

router.get('/health', async (req, res) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 5), 24 * 60);
  // TE-04: requests refused for going over a business's share, and cache use, since this instance started.
  res.json({ minutes, tenants: await tenantHealth(minutes), limits: { ...limitStats } });
});
router.get('/health/:tenantId', async (req, res) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 60, 5), 24 * 60);
  const t = (await adminPool.query('SELECT id, slug, name FROM tenants WHERE id = $1', [uuid(req.params.tenantId)])).rows[0];
  if (!t) throw notFound('Business not found');
  res.json({ tenant: t, minutes, ...(await tenantDetail(t.id, minutes)) });
});

export default router;
