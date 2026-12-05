// TE-04: tenant-aware rate limiting and caching (noisy neighbours).
//
// Rate: each business has a token bucket sized by its plan
// (plans.api_requests_per_minute): a burst of a quarter of a minute's
// allowance, refilled continuously. Concurrency: at most
// plans.api_max_concurrent of its requests run at once, so one business's
// slow reports cannot take every database connection. Over either limit the
// request gets 429 with Retry-After; the till's offline queue waits and
// retries. Limits are per app instance (with N instances behind the proxy a
// business gets up to N times the allowance), which bounds load per instance.
//
// Cache: hot, read-mostly lists (the till's product list, modifiers) are
// cached per business and store scope. Any successful write by the business
// moves its cache version on, so nothing stale is served after its own
// changes; entries also expire after CACHE_TTL_MS for changes made outside a
// request (webhooks, background jobs). Each business has its own bounded
// space, so one business with many catalogues cannot evict the others.
import { adminPool } from './db.js';

const PLAN_TTL_MS = 60_000;
export const CACHE_TTL_MS = 30_000;
const PER_TENANT_ENTRIES = 50;
const MAX_TENANTS = 2000;
const MAX_ENTRY_BYTES = 2_000_000;

const tenants = new Map(); // tenantId -> { tokens, at, inflight, plan, planAt, version, cache: Map }
export const stats = { limited: 0, busy: 0, hits: 0, misses: 0 };
// The automated tests drive one business far faster than any shop; they turn limits off except where tested.
let limitsOn = process.env.TENANT_RATE_LIMITS !== 'off';
export function setRateLimits(on) { limitsOn = on; }

function slot(tenantId) {
  let t = tenants.get(tenantId);
  if (!t) {
    t = { tokens: null, at: Date.now(), inflight: 0, plan: null, planAt: 0, version: 0, cache: new Map() };
    tenants.set(tenantId, t);
    if (tenants.size > MAX_TENANTS) {
      for (const [id, other] of tenants) { if (other.inflight === 0) { tenants.delete(id); break; } }
    }
  } else {
    tenants.delete(tenantId); // keep recently used businesses at the end
    tenants.set(tenantId, t);
  }
  return t;
}

async function planFor(t, tenantId) {
  if (t.plan && Date.now() - t.planAt < PLAN_TTL_MS) return t.plan;
  const row = (await adminPool.query(
    `SELECT p.api_requests_per_minute AS rate, p.api_max_concurrent AS concurrent
       FROM tenants x JOIN plans p ON p.code = x.plan_code WHERE x.id = $1`, [tenantId])).rows[0];
  t.plan = row || { rate: 600, concurrent: 10 };
  t.planAt = Date.now();
  return t.plan;
}

/** The live state of a business (tests use it to simulate requests in progress). */
export const slotFor = slot;

/** For tests and the platform console: forget a business's state (limits re-read, cache emptied). */
export function resetTenant(tenantId) { tenants.delete(tenantId); }
export function tenantState(tenantId) {
  const t = tenants.get(tenantId);
  return t ? { tokens: t.tokens, inflight: t.inflight, plan: t.plan, version: t.version, cached: t.cache.size } : null;
}

export async function tenantRateLimit(req, res, next) {
  const tenantId = req.auth?.tenantId;
  if (!tenantId) return next();
  if (!limitsOn) { invalidateAfterWrite(req, res, tenantId); return next(); }
  let t;
  let plan;
  try {
    t = slot(tenantId);
    plan = await planFor(t, tenantId);
  } catch (err) { return next(err); }
  const burst = Math.max(10, Math.floor(plan.rate / 4));
  const perMs = plan.rate / 60_000;
  const now = Date.now();
  t.tokens = Math.min(burst, (t.tokens ?? burst) + (now - t.at) * perMs);
  t.at = now;
  res.set('X-Business-RateLimit-Limit', String(plan.rate));
  if (t.tokens < 1) {
    stats.limited++;
    const wait = Math.ceil((1 - t.tokens) / perMs / 1000);
    res.set('Retry-After', String(Math.max(1, wait)));
    return res.status(429).json({ error: 'Your business is sending too many requests right now. Please try again in a moment.', retry_after: Math.max(1, wait) });
  }
  if (t.inflight >= plan.concurrent) {
    stats.busy++;
    res.set('Retry-After', '1');
    return res.status(429).json({ error: 'Your business has too many requests in progress. Please try again in a moment.', retry_after: 1 });
  }
  t.tokens -= 1;
  res.set('X-Business-RateLimit-Remaining', String(Math.floor(t.tokens)));
  t.inflight++;
  let done = false;
  const end = () => { if (!done) { done = true; t.inflight--; } };
  res.on('finish', end);
  res.on('close', end);
  invalidateAfterWrite(req, res, tenantId);
  next();
}

/**
 * A successful write may change anything this business reads: its cache moves
 * on. Done before the response is sent, so the client's next read is fresh.
 */
function invalidateAfterWrite(req, res, tenantId) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const writeHead = res.writeHead;
  res.writeHead = function (...args) {
    if (res.statusCode < 400) invalidateTenant(tenantId);
    return writeHead.apply(this, args);
  };
}

/** Drops a business's cached reads (after a write, or a change made outside a request). */
export function invalidateTenant(tenantId) {
  const t = tenants.get(tenantId);
  if (t) { t.version++; t.cache.clear(); }
}

/** Caches successful GET responses per business, store scope and URL. */
export function tenantCache(req, res, next) {
  const tenantId = req.auth?.tenantId;
  if (req.method !== 'GET' || !tenantId) return next();
  const t = slot(tenantId);
  const key = `${(req.auth.storeIds || []).join(',')}|${req.originalUrl}`;
  const hit = t.cache.get(key);
  if (hit && hit.version === t.version && Date.now() - hit.at < CACHE_TTL_MS) {
    stats.hits++;
    t.cache.delete(key); t.cache.set(key, hit); // most recently used last
    res.set('X-Cache', 'HIT');
    res.type('application/json');
    return res.send(hit.body);
  }
  stats.misses++;
  res.set('X-Cache', 'MISS');
  const version = t.version;
  const json = res.json.bind(res);
  res.json = (data) => {
    if (res.statusCode === 200) {
      const body = JSON.stringify(data);
      if (body.length <= MAX_ENTRY_BYTES && t.version === version) {
        t.cache.set(key, { body, at: Date.now(), version });
        while (t.cache.size > PER_TENANT_ENTRIES) t.cache.delete(t.cache.keys().next().value);
      }
      res.type('application/json');
      return res.send(body);
    }
    return json(data);
  };
  next();
}
