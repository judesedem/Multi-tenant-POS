// TE-03: idempotency keys on every write API (POST, PUT, PATCH, DELETE).
//
// A client that retries a write sends the same Idempotency-Key header as the
// first attempt. The first response is stored and replayed to retries
// (marked Idempotent-Replayed: true), so a write whose response was lost
// (flaky till network, offline sync, integration retries) is never applied
// twice. The same key with a different request is refused (422); a retry
// while the first attempt is still running gets 409. Responses that a retry
// should not repeat (5xx, 401, 403, 409, 429) are not kept, so the retry runs.
import crypto from 'node:crypto';
import { adminPool } from './db.js';

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const RETRYABLE = new Set([401, 403, 409, 429]);
const STALE_MS = 60_000; // an attempt this old that never finished (a crashed instance) may be taken over
const MAX_BODY = 1_000_000;

function scopeOf(auth) {
  if (!auth) return null;
  if (auth.apiKeyId) return `apikey:${auth.apiKeyId}`;
  if (auth.scope === 'platform') return `platform:${auth.userId}`;
  if (auth.memberId) return `member:${auth.memberId}`;
  return auth.userId ? `user:${auth.userId}` : null;
}

export function requestHash(req) {
  return crypto.createHash('sha256').update(`${req.method} ${req.originalUrl}\n`).update(req.rawBody || '').digest('hex');
}

export async function idempotency(req, res, next) {
  const key = req.get('Idempotency-Key');
  if (!WRITE.has(req.method) || key === undefined) return next();
  if (!/^[\x21-\x7e]{8,200}$/.test(key)) {
    return res.status(400).json({ error: 'Idempotency-Key must be 8 to 200 visible characters (a UUID is ideal)' });
  }
  const scope = scopeOf(req.auth);
  if (!scope) return next();
  const hash = requestHash(req);
  try {
    let claimed = (await adminPool.query(
      `INSERT INTO idempotency_keys (scope, key, tenant_id, method, path, request_hash) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING RETURNING scope`,
      [scope, key, req.auth.tenantId || null, req.method, req.originalUrl.slice(0, 500), hash])).rowCount === 1;
    if (!claimed) {
      const prior = (await adminPool.query('SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2', [scope, key])).rows[0];
      if (prior && prior.request_hash !== hash) {
        return res.status(422).json({ error: 'This Idempotency-Key was already used for a different request' });
      }
      if (prior?.state === 'done') {
        res.set('Idempotent-Replayed', 'true');
        if (prior.response_type) res.set('Content-Type', prior.response_type);
        return res.status(prior.response_status).send(prior.response_body ?? '');
      }
      // Still running, unless the attempt was abandoned by a crashed instance: then take it over.
      claimed = prior ? (await adminPool.query(
        `UPDATE idempotency_keys SET created_at = now() WHERE scope = $1 AND key = $2 AND state = 'in_progress' AND created_at < now() - make_interval(secs => $3)
         RETURNING scope`, [scope, key, STALE_MS / 1000])).rowCount === 1 : false;
      if (!claimed && prior) {
        res.set('Retry-After', '1');
        return res.status(409).json({ error: 'A request with this Idempotency-Key is still being processed; retry shortly' });
      }
      if (!prior) return idempotency(req, res, next); // expired between the two queries
    }
  } catch (err) {
    return next(err);
  }

  // Keep what the handler sends, then store it when the response has gone out.
  let body = '';
  const send = res.send.bind(res);
  res.send = (chunk) => {
    if (chunk !== undefined && chunk !== null && typeof chunk !== 'object') body = String(chunk);
    else if (Buffer.isBuffer(chunk)) body = chunk.toString('utf8');
    else if (chunk && typeof chunk === 'object') body = JSON.stringify(chunk);
    return send(chunk);
  };
  let settled = false;
  const settle = async (finished) => {
    if (settled) return;
    settled = true;
    const keep = finished && res.statusCode < 500 && !RETRYABLE.has(res.statusCode) && body.length <= MAX_BODY;
    try {
      if (keep) {
        await adminPool.query(
          `UPDATE idempotency_keys SET state = 'done', response_status = $3, response_type = $4, response_body = $5, completed_at = now()
            WHERE scope = $1 AND key = $2`, [scope, key, res.statusCode, String(res.get('Content-Type') || ''), body]);
      } else {
        await adminPool.query("DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND state = 'in_progress'", [scope, key]);
      }
    } catch (err) {
      console.error('[idempotency] could not store the response', err.message);
    }
  };
  res.on('finish', () => settle(true));
  res.on('close', () => settle(res.writableFinished));
  next();
}

/** Hourly: keys are kept for 24 hours. */
export async function pruneIdempotencyKeys() {
  return (await adminPool.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'")).rowCount;
}
