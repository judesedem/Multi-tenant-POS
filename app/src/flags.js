// US-1304: feature flags. Read from the database with a short cache, so a
// change made in the platform console takes effect within a few seconds on
// every app instance, with no redeploy.
import { adminPool } from './db.js';
import { HttpError } from './http.js';

const TTL_MS = 5_000;
let cache = null;
let loadedAt = 0;

async function load() {
  if (cache && Date.now() - loadedAt < TTL_MS) return cache;
  const [flags, overrides] = await Promise.all([
    adminPool.query('SELECT key, default_enabled, plan_codes FROM feature_flags'),
    adminPool.query('SELECT flag_key, tenant_id, enabled FROM feature_flag_overrides'),
  ]);
  const byTenant = new Map();
  for (const o of overrides.rows) {
    if (!byTenant.has(o.tenant_id)) byTenant.set(o.tenant_id, new Map());
    byTenant.get(o.tenant_id).set(o.flag_key, o.enabled);
  }
  cache = { flags: flags.rows, byTenant };
  loadedAt = Date.now();
  return cache;
}

/** Forget the cache on this instance (others pick changes up within TTL_MS). */
export function invalidateFlags() {
  cache = null;
}

/** Override, then plan, then default. */
export function resolve(flag, planCode, override) {
  if (override !== undefined) return { enabled: override, source: 'business' };
  if (flag.plan_codes.includes(planCode)) return { enabled: true, source: 'plan' };
  return { enabled: flag.default_enabled, source: 'default' };
}

/** Every flag for one business: { key: true/false }. */
export async function featuresFor(tenantId, planCode) {
  const { flags, byTenant } = await load();
  if (planCode === undefined) {
    planCode = (await adminPool.query('SELECT plan_code FROM tenants WHERE id = $1', [tenantId])).rows[0]?.plan_code;
  }
  const mine = byTenant.get(tenantId) || new Map();
  return Object.fromEntries(flags.map((f) => [f.key, resolve(f, planCode, mine.get(f.key)).enabled]));
}

export async function isEnabled(tenantId, key) {
  return Boolean((await featuresFor(tenantId))[key]);
}

/** Express middleware: 404-like refusal when the feature is off for this business. */
export function requireFeature(key) {
  return async (req, _res, next) => {
    try {
      if (req.auth?.tenantId && await isEnabled(req.auth.tenantId, key)) return next();
      next(new HttpError(403, 'This feature is not available for your business yet', { feature_disabled: key }));
    } catch (err) { next(err); }
  };
}
