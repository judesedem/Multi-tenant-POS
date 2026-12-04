// US-1001: API keys for the public REST API (/api/v1). Keys belong to one
// business, carry a subset of the creator's permissions, are rate limited per
// key, and can be revoked. Only a hash of each key is stored.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { adminPool } from '../db.js';
import { HttpError, audit, badRequest, conflict, forbidden, int, notFound, str, tx, uuid } from '../http.js';
import { PERMISSIONS } from '../permissions.js';

const router = Router();
const manage = requirePermission('settings.manage');

// What a key may be given: back-office work that needs no staff member at a till.
export const API_PERMISSIONS = ['products.manage', 'inventory.manage', 'customers.manage', 'sales.view', 'reports.view'];

const hash = (key) => crypto.createHash('sha256').update(key).digest('hex');

router.get('/', manage, async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT k.id, k.name, k.prefix, k.permissions, k.rate_limit_per_minute, k.created_at, k.last_used_at, k.revoked_at,
            u.full_name AS created_by_name
       FROM api_keys k LEFT JOIN memberships m ON m.id = k.created_by LEFT JOIN users u ON u.id = m.user_id
      ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`)).rows));
});

router.get('/permissions', manage, (_req, res) => {
  res.json(API_PERMISSIONS.map((p) => ({ key: p, label: PERMISSIONS[p] })));
});

router.post('/', manage, async (req, res) => {
  const name = str(req.body?.name, { field: 'Name', required: true, max: 80 });
  const permissions = [...new Set(Array.isArray(req.body?.permissions) ? req.body.permissions : [])];
  if (!permissions.length) throw badRequest('Choose at least one permission for the key');
  const bad = permissions.find((p) => !API_PERMISSIONS.includes(p));
  if (bad) throw badRequest(`API keys cannot have "${bad}"`);
  // Nobody can create a key that can do more than they can.
  const missing = permissions.find((p) => !req.auth.permissions.includes(p));
  if (missing) throw forbidden(`You cannot give a key a permission you do not have: ${PERMISSIONS[missing]}`);
  const limit = int(req.body?.rate_limit_per_minute ?? 120, { field: 'Requests per minute', min: 1, max: 10000 });
  const prefix = `tc_live_${crypto.randomBytes(4).toString('hex')}`;
  const key = `${prefix}_${crypto.randomBytes(24).toString('base64url')}`;
  const row = await tx(req, async (c) => {
    if ((await c.query('SELECT count(*)::int AS n FROM api_keys WHERE revoked_at IS NULL')).rows[0].n >= 20) {
      throw conflict('A business can have up to 20 active keys. Revoke one you no longer use.');
    }
    const r = (await c.query(
      `INSERT INTO api_keys (tenant_id, name, prefix, key_hash, permissions, rate_limit_per_minute, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6)
       RETURNING id, name, prefix, permissions, rate_limit_per_minute, created_at`,
      [name, prefix, hash(key), permissions, limit, req.auth.memberId])).rows[0];
    await audit(c, req, 'api_key.created', 'api_key', r.id, { name, prefix, permissions, rate_limit_per_minute: limit });
    return r;
  });
  // The only time the key is ever shown.
  res.status(201).json({ ...row, key });
});

router.post('/:id/revoke', manage, async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query(
      'UPDATE api_keys SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING name, prefix',
      [id, req.auth.memberId])).rows[0];
    if (!r) throw notFound('Active key not found');
    await audit(c, req, 'api_key.revoked', 'api_key', id, r);
  });
  res.status(204).end();
});

export default router;

// ---------------------------------------------------------------- /api/v1 authentication

/**
 * Authenticates /api/v1 requests by API key (Authorization: Bearer tc_live_…).
 * The request runs with the key's permissions only, under the key's name.
 */
export async function apiKeyAuth(req, _res, next) {
  const header = req.get('authorization') || '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const m = /^(tc_live_[0-9a-f]{8})_[A-Za-z0-9_-]{20,}$/.exec(key);
  if (!m) return next(new HttpError(401, 'Send an API key as "Authorization: Bearer tc_live_…"'));
  const row = (await adminPool.query(
    `SELECT k.*, t.status AS tenant_status FROM api_keys k JOIN tenants t ON t.id = k.tenant_id WHERE k.prefix = $1`, [m[1]])).rows[0];
  const given = Buffer.from(hash(key));
  if (!row || !crypto.timingSafeEqual(given, Buffer.from(row.key_hash)) || row.revoked_at) {
    return next(new HttpError(401, 'This API key is not valid or has been revoked'));
  }
  if (row.tenant_status !== 'active') return next(new HttpError(403, 'This business account is suspended'));
  if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000) {
    await adminPool.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id]);
  }
  req.auth = { scope: 'tenant', tenantId: row.tenant_id, memberId: null, apiKeyId: row.id, name: `API key: ${row.name}`,
    permissions: row.permissions, role: 'api', discountLimitPct: 0, rateLimit: row.rate_limit_per_minute };
  next();
}

// Fixed one-minute windows per key. In-memory, so per app instance; a
// multi-instance deployment would keep these counters in Redis.
const windows = new Map();
export function rateLimit(req, res, next) {
  const id = req.auth.apiKeyId;
  const now = Date.now();
  const minute = Math.floor(now / 60_000);
  let w = windows.get(id);
  if (!w || w.minute !== minute) { w = { minute, count: 0 }; windows.set(id, w); }
  w.count++;
  const limit = req.auth.rateLimit;
  const reset = (minute + 1) * 60;
  res.set({ 'X-RateLimit-Limit': String(limit), 'X-RateLimit-Remaining': String(Math.max(0, limit - w.count)), 'X-RateLimit-Reset': String(reset) });
  if (w.count > limit) {
    res.set('Retry-After', String(Math.max(1, reset - Math.floor(now / 1000))));
    return next(new HttpError(429, `Rate limit of ${limit} requests per minute reached for this key`));
  }
  if (windows.size > 10_000) for (const [k, v] of windows) if (v.minute !== minute) windows.delete(k);
  next();
}
