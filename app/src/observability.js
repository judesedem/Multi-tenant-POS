// US-1303: per-tenant metrics and error tracking. Every API request is timed
// and counted per business, route and minute (in memory, written to the
// database every minute); every server error is stored with the business,
// request id and a fingerprint that groups repeats. The platform console reads
// both, together with each business's offline sync backlog.
import crypto from 'node:crypto';
import { adminPool } from './db.js';

export const BUCKETS = [25, 50, 100, 250, 500, 1000, 2500, 5000, Infinity];
const pending = new Map();
const minuteOf = (t) => new Date(Math.floor(t / 60_000) * 60_000);

/** The route pattern (not the raw path), so /sales/:id groups every sale. */
export function routeOf(req) {
  const pattern = req.route?.path;
  if (pattern) return `${req.method} ${req.baseUrl || ''}${pattern === '/' && req.baseUrl ? '' : pattern}`.slice(0, 200);
  return `${req.method} ${(req.baseUrl || req.path.split('/').slice(0, 3).join('/')) || '/'} (unmatched)`.slice(0, 200);
}

export function record({ tenantId = null, route, status, ms, at = Date.now() }) {
  const minute = minuteOf(at).toISOString();
  const key = `${minute}|${tenantId || ''}|${route}`;
  let m = pending.get(key);
  if (!m) { m = { minute, tenantId, route, requests: 0, e5: 0, e4: 0, total: 0, max: 0, buckets: BUCKETS.map(() => 0) }; pending.set(key, m); }
  m.requests++;
  if (status >= 500) m.e5++;
  else if (status >= 400) m.e4++;
  m.total += ms;
  m.max = Math.max(m.max, ms);
  m.buckets[BUCKETS.findIndex((b) => ms <= b)]++;
}

/** Express middleware: request id, timing and counting. */
export function requestMetrics(req, res, next) {
  const started = process.hrtime.bigint();
  req.id = String(req.get('x-request-id') || '').replace(/[^\w-]/g, '').slice(0, 64) || crypto.randomUUID();
  res.set('X-Request-Id', req.id);
  res.on('finish', () => {
    if (!req.originalUrl.startsWith('/api/')) return;
    record({ tenantId: req.auth?.tenantId || null, route: routeOf(req), status: res.statusCode,
      ms: Number(process.hrtime.bigint() - started) / 1e6 });
  });
  next();
}

/** Writes the counters to the database (every minute, and on shutdown). */
export async function flushMetrics() {
  const rows = [...pending.values()];
  pending.clear();
  for (const m of rows) {
    await adminPool.query(
      `INSERT INTO tenant_request_metrics (minute, tenant_id, route, requests, errors_5xx, errors_4xx, total_ms, max_ms, buckets)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (minute, coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), route) DO UPDATE SET
         requests = tenant_request_metrics.requests + EXCLUDED.requests,
         errors_5xx = tenant_request_metrics.errors_5xx + EXCLUDED.errors_5xx,
         errors_4xx = tenant_request_metrics.errors_4xx + EXCLUDED.errors_4xx,
         total_ms = tenant_request_metrics.total_ms + EXCLUDED.total_ms,
         max_ms = greatest(tenant_request_metrics.max_ms, EXCLUDED.max_ms),
         buckets = (SELECT array_agg(a + b ORDER BY i) FROM unnest(tenant_request_metrics.buckets, EXCLUDED.buckets) WITH ORDINALITY AS u(a, b, i))`,
      [m.minute, m.tenantId, m.route, m.requests, m.e5, m.e4, m.total, m.max, m.buckets],
    ).catch((err) => console.error('[metrics] flush failed', err.message));
  }
  return rows.length;
}

/** Same error, same place: one fingerprint (numbers and ids removed from the message). */
export function fingerprint(err, route) {
  const msg = String(err?.message || err).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id').replace(/\d+/g, 'N');
  const frame = String(err?.stack || '').split('\n').find((l) => l.includes('/src/')) || '';
  return crypto.createHash('sha1').update(`${route}|${msg}|${frame.replace(/:\d+:\d+\)?$/, '')}`).digest('hex').slice(0, 16);
}

/** Stores a server error, tagged with the business and request. */
export async function captureError(err, req, status) {
  const route = routeOf(req);
  await adminPool.query(
    `INSERT INTO error_events (tenant_id, member_id, request_id, method, route, status, fingerprint, message, stack)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [req.auth?.tenantId || null, req.auth?.memberId || null, req.id || '', req.method, route, status, fingerprint(err, route),
      String(err?.message || err).slice(0, 1000), String(err?.stack || '').slice(0, 4000)],
  ).catch((e) => console.error('[errors] capture failed', e.message));
}

/** Latency percentile from bucket counts (upper bound of the bucket it falls in). */
export function percentile(buckets, p) {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i];
    if (seen >= total * p) return BUCKETS[i] === Infinity ? 10_000 : BUCKETS[i];
  }
  return null;
}

const ALERT = { minRequests: 20, errorRatePct: 5, p95Ms: 2500, backlog: 25 };

/** Per business over the last `minutes`: traffic, error rate, latency, sync backlog, last error. */
export async function tenantHealth(minutes = 60) {
  await flushMetrics();
  const rows = (await adminPool.query(
    `WITH m AS (
       SELECT tenant_id, sum(requests)::int AS requests, sum(errors_5xx)::int AS errors_5xx, sum(errors_4xx)::int AS errors_4xx,
              sum(total_ms) AS total_ms, max(max_ms) AS max_ms
         FROM tenant_request_metrics WHERE minute > now() - make_interval(mins => $1) GROUP BY tenant_id),
     b AS (
       SELECT x.tenant_id, u.i, sum(u.v)::int AS s
         FROM tenant_request_metrics x, unnest(x.buckets) WITH ORDINALITY AS u(v, i)
        WHERE x.minute > now() - make_interval(mins => $1) GROUP BY x.tenant_id, u.i),
     bb AS (SELECT tenant_id, array_agg(s ORDER BY i) AS buckets FROM b GROUP BY tenant_id)
     SELECT t.id AS tenant_id, t.slug, t.name, t.status, coalesce(m.requests, 0) AS requests, coalesce(m.errors_5xx, 0) AS errors_5xx,
            coalesce(m.errors_4xx, 0) AS errors_4xx, m.total_ms, m.max_ms, bb.buckets,
            (SELECT coalesce(sum(r.queued_sales), 0)::int FROM registers r WHERE r.tenant_id = t.id AND r.active) AS sync_backlog,
            (SELECT count(*)::int FROM registers r WHERE r.tenant_id = t.id AND r.active AND r.queued_sales > 0) AS registers_behind,
            (SELECT count(*)::int FROM payments p WHERE p.tenant_id = t.id AND p.capture_status = 'pending') AS cards_to_capture,
            (SELECT max(e.created_at) FROM error_events e WHERE e.tenant_id = t.id) AS last_error_at
       FROM tenants t LEFT JOIN m ON m.tenant_id = t.id LEFT JOIN bb ON bb.tenant_id = t.id
      WHERE t.closed_at IS NULL
      ORDER BY coalesce(m.errors_5xx, 0) DESC, coalesce(m.requests, 0) DESC, t.name`, [minutes])).rows;
  return rows.map((r) => {
    const errorRate = r.requests ? Math.round((1000 * r.errors_5xx) / r.requests) / 10 : 0;
    const p95 = r.buckets ? percentile(r.buckets, 0.95) : null;
    const alerts = [];
    if (r.requests >= ALERT.minRequests && errorRate >= ALERT.errorRatePct) alerts.push(`error rate ${errorRate}%`);
    if (p95 && p95 >= ALERT.p95Ms && r.requests >= ALERT.minRequests) alerts.push(`slow (p95 ≤ ${p95} ms)`);
    if (r.sync_backlog >= ALERT.backlog) alerts.push(`${r.sync_backlog} sales waiting to sync`);
    return { tenant_id: r.tenant_id, slug: r.slug, name: r.name, status: r.status, requests: r.requests, errors_5xx: r.errors_5xx,
      errors_4xx: r.errors_4xx, error_rate_pct: errorRate, avg_ms: r.requests ? Math.round(r.total_ms / r.requests) : null,
      p50_ms: r.buckets ? percentile(r.buckets, 0.5) : null, p95_ms: p95, max_ms: r.max_ms ? Math.round(r.max_ms) : null,
      sync_backlog: r.sync_backlog, registers_behind: r.registers_behind, cards_to_capture: r.cards_to_capture,
      last_error_at: r.last_error_at, alerts };
  });
}

/** One business, minute by minute, with its routes and grouped errors. */
export async function tenantDetail(tenantId, minutes = 60) {
  await flushMetrics();
  const series = (await adminPool.query(
    `SELECT g.minute, coalesce(sum(m.requests), 0)::int AS requests, coalesce(sum(m.errors_5xx), 0)::int AS errors_5xx,
            CASE WHEN sum(m.requests) > 0 THEN round(sum(m.total_ms) / sum(m.requests)) END AS avg_ms
       FROM generate_series(date_trunc('minute', now()) - make_interval(mins => $2 - 1), date_trunc('minute', now()), interval '1 minute') g(minute)
       LEFT JOIN tenant_request_metrics m ON m.minute = g.minute AND m.tenant_id = $1
      GROUP BY g.minute ORDER BY g.minute`, [tenantId, minutes])).rows.map((r) => ({ ...r, avg_ms: r.avg_ms == null ? null : Number(r.avg_ms) }));
  const routes = (await adminPool.query(
    `SELECT route, sum(requests)::int AS requests, sum(errors_5xx)::int AS errors_5xx, round(sum(total_ms) / nullif(sum(requests), 0)) AS avg_ms,
            max(max_ms) AS max_ms
       FROM tenant_request_metrics WHERE tenant_id = $1 AND minute > now() - make_interval(mins => $2)
      GROUP BY route ORDER BY sum(errors_5xx) DESC, sum(total_ms) DESC LIMIT 20`, [tenantId, minutes])).rows
    .map((r) => ({ ...r, avg_ms: r.avg_ms == null ? null : Number(r.avg_ms), max_ms: r.max_ms == null ? null : Math.round(r.max_ms) }));
  const errors = (await adminPool.query(
    `SELECT fingerprint, route, status, (array_agg(message ORDER BY created_at DESC))[1] AS message,
            (array_agg(request_id ORDER BY created_at DESC))[1] AS last_request_id,
            (array_agg(stack ORDER BY created_at DESC))[1] AS stack, count(*)::int AS occurrences, min(created_at) AS first_seen, max(created_at) AS last_seen
       FROM error_events WHERE tenant_id = $1 AND created_at > now() - interval '7 days'
      GROUP BY fingerprint, route, status ORDER BY max(created_at) DESC LIMIT 50`, [tenantId])).rows;
  const registers = (await adminPool.query(
    `SELECT r.name, s.name AS store_name, r.queued_sales, r.last_seen_at FROM registers r JOIN stores s ON s.id = r.store_id
      WHERE r.tenant_id = $1 AND r.active ORDER BY r.queued_sales DESC, s.name, r.name`, [tenantId])).rows;
  return { series, routes, errors, registers };
}

/** Keeps two weeks of metrics and a month of errors. */
export async function pruneObservability() {
  await adminPool.query("DELETE FROM tenant_request_metrics WHERE minute < now() - interval '14 days'");
  await adminPool.query("DELETE FROM error_events WHERE created_at < now() - interval '30 days'");
}
