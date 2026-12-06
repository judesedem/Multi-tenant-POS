// US-1002: outgoing webhooks. emitEvent() queues a delivery for every
// subscribed endpoint inside the caller's transaction; deliverDue() sends
// them, signed, and retries failures with back-off.
//
// Signature (like Stripe's): header X-TillCloud-Signature: t=<unix>,v1=<hex>
// where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Receivers should check
// it and reject timestamps more than five minutes old.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { adminPool } from './db.js';
import { decryptSecret } from './mfa.js';

export const EVENTS = {
  'sale.created': 'A sale is completed (including offline sales when they sync)',
  'sale.refunded': 'A sale is refunded, in full or in part',
  'stock.changed': 'Stock of a product changes in a store (sales, refunds, adjustments, deliveries)',
};
// Wait before attempt 2, 3, … ; after the last, the delivery is marked failed.
export const BACKOFF_SECONDS = [60, 300, 1800, 7200, 43200];
const TIMEOUT_MS = 10_000;
const DNS_TIMEOUT_MS = 5_000;

/** Resolves like p, or rejects after ms (a DNS lookup has no timeout of its own). */
function withTimeout(p, ms) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out')), ms); })])
    .finally(() => clearTimeout(timer));
}

/** Queues `type` for every active endpoint of the current tenant that wants it. */
export async function emitEvent(client, type, data) {
  const eventId = crypto.randomUUID();
  await client.query(
    `INSERT INTO webhook_deliveries (tenant_id, endpoint_id, event_id, event_type, payload)
     SELECT current_tenant_id(), e.id, $1::text::uuid, $2::text,
            jsonb_build_object('id', $1::text, 'type', $2::text, 'created_at', now(), 'business_id', current_tenant_id(), 'data', $3::jsonb)
       FROM webhook_endpoints e WHERE e.active AND $2::text = ANY(e.events)`,
    [eventId, type, JSON.stringify(data)]);
}

export function signature(secret, body, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

// Webhook URLs are typed in by customers; the server must not be pointed at
// itself or the private network (SSRF). Allowed in development and tests only.
const allowPrivate = () => process.env.WEBHOOK_ALLOW_PRIVATE === '1';
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80')
    || (v6.startsWith('::ffff:') && privateAddress(v6.slice(7)));
}

/** Throws a readable error if the URL may not be used as a webhook. */
export async function checkUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Enter a full URL, like https://example.com/hooks/tillcloud'); }
  if (url.username || url.password) throw new Error('The URL must not contain a user name or password');
  if (!allowPrivate() && url.protocol !== 'https:') throw new Error('Webhook URLs must use https');
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Webhook URLs must use https');
  if (allowPrivate()) return url;
  const addrs = await withTimeout(dns.lookup(url.hostname, { all: true }), DNS_TIMEOUT_MS).catch(() => []);
  if (!addrs.length) throw new Error(`${url.hostname} could not be found`);
  if (addrs.some((a) => privateAddress(a.address))) throw new Error('Webhook URLs must point to a public address');
  return url;
}

async function send(delivery, endpoint) {
  const body = JSON.stringify(delivery.payload);
  const started = Date.now();
  try {
    await checkUrl(endpoint.url); // re-checked at send time: DNS can change
    const res = await fetch(endpoint.url, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'TillCloud-Webhooks/1.0',
        'X-TillCloud-Event': delivery.event_type, 'X-TillCloud-Delivery': delivery.id,
        'X-TillCloud-Signature': signature(decryptSecret(endpoint.secret_enc), body) },
    });
    await res.body?.cancel().catch(() => {});
    return { ok: res.status >= 200 && res.status < 300, code: res.status, error: res.status >= 300 ? `HTTP ${res.status}` : '', ms: Date.now() - started };
  } catch (err) {
    return { ok: false, code: null, error: err.name === 'TimeoutError' ? `No answer within ${TIMEOUT_MS / 1000} s` : err.message, ms: Date.now() - started };
  }
}

// F1 (docs/failure-analysis.md): no database connection or lock is held while
// waiting on a customer's server. A run claims a batch with a short lease in
// one statement, sends it a few at a time with no transaction open, then
// records each result in its own statement. At most PER_ENDPOINT deliveries
// per endpoint are claimed in a run, so one slow or dead receiver cannot hold
// up every other business's webhooks.
export const LEASE_SECONDS = 120; // longer than a send can take: DNS (5 s) + POST (10 s)
const CONCURRENCY = 10;
const PER_ENDPOINT = 5;

/** Claims up to `limit` due deliveries (or one, by id); returns them with their endpoint. */
async function claim(limit, deliveryId) {
  return (await adminPool.query(
    `WITH candidates AS (
       SELECT id FROM (
         SELECT d.id, d.next_attempt_at, row_number() OVER (PARTITION BY d.endpoint_id ORDER BY d.next_attempt_at) AS n
           FROM webhook_deliveries d
          WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND (d.lease_until IS NULL OR d.lease_until < now())
            AND ($2::uuid IS NULL OR d.id = $2)
       ) ranked WHERE n <= $3 ORDER BY next_attempt_at LIMIT $1
     ), locked AS (
       SELECT d.id FROM webhook_deliveries d JOIN candidates c ON c.id = d.id
        WHERE d.status = 'pending' AND (d.lease_until IS NULL OR d.lease_until < now())
          FOR UPDATE OF d SKIP LOCKED
     ), claimed AS (
       UPDATE webhook_deliveries d SET lease_until = now() + make_interval(secs => $4)
         FROM locked WHERE d.id = locked.id RETURNING d.*
     )
     SELECT c.*, e.url, e.secret_enc, e.active FROM claimed c JOIN webhook_endpoints e ON e.id = c.endpoint_id
      ORDER BY c.next_attempt_at`, [limit, deliveryId, deliveryId ? 1 : PER_ENDPOINT, LEASE_SECONDS])).rows;
}

async function record(d, r) {
  const attempts = d.attempts + 1;
  if (r.ok) {
    await adminPool.query(`UPDATE webhook_deliveries SET status = 'succeeded', attempts = $2, last_status_code = $3, last_error = '',
                                 last_duration_ms = $4, delivered_at = now(), lease_until = NULL WHERE id = $1`, [d.id, attempts, r.code, r.ms]);
    return 'succeeded';
  }
  const wait = d.active ? BACKOFF_SECONDS[attempts - 1] : null;
  await adminPool.query(
    `UPDATE webhook_deliveries SET attempts = $2, last_status_code = $3, last_error = $4, last_duration_ms = $5, lease_until = NULL,
            status = CASE WHEN $6::int IS NULL THEN 'failed' ELSE 'pending' END,
            next_attempt_at = CASE WHEN $6::int IS NULL THEN next_attempt_at ELSE now() + make_interval(secs => $6) END
      WHERE id = $1`, [d.id, attempts, r.code, r.error.slice(0, 300), r.ms, wait ?? null]);
  return wait == null ? 'failed' : 'retrying';
}

/** Sends every delivery that is due (all businesses), or one by id. Returns counts. */
export async function deliverDue({ limit = 50, deliveryId = null } = {}) {
  const due = await claim(limit, deliveryId);
  const out = { succeeded: 0, retrying: 0, failed: 0 };
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const d = due[next++];
      const r = d.active ? await send(d, d) : { ok: false, code: null, error: 'The endpoint is disabled', ms: 0 };
      out[await record(d, r)]++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker));
  return out;
}
