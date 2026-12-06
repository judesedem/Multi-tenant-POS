// TE-06: the till's sync rules, kept free of browser APIs so the server's test
// suite can check them. The till keeps every sale it rings up offline in an
// outbox; these functions decide when each one is sent again and what an
// answer from the server means for it.

export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

/**
 * Wait before attempt number `attempts` (1 = first retry): doubling from 2 s
 * up to 5 minutes, with "full jitter" so a shop's tills that come back online
 * together do not all retry in the same instant.
 */
export function backoffMs(attempts, random = Math.random) {
  if (attempts <= 0) return 0;
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempts - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/**
 * What an attempt to send a queued sale means for it:
 *  - 'synced': the server has it (201 new, 200 an earlier attempt's sale);
 *  - 'retry':  not a verdict on the sale (no connection, rate limited, signed
 *              out or locked, server trouble, the first attempt still running):
 *              keep it, in order, and try later;
 *  - 'park':   the server refused the sale itself (e.g. no open shift, invalid
 *              data): move it aside for a manager so the rest can sync.
 */
export function classify({ network = false, status = 0, retryAfter = false } = {}) {
  if (network) return 'retry';
  if (status === 200 || status === 201) return 'synced';
  if (status === 401 || status === 408 || status === 429 || status >= 500) return 'retry';
  // 409 with Retry-After: the first attempt is still running on the server.
  // Any other 409 (no open shift, table closed…) is a verdict on the sale.
  if (status === 409 && retryAfter) return 'retry';
  if (status >= 400) return 'park';
  return 'retry';
}

/**
 * F3 (docs/failure-analysis.md): whether a sale the till tried to send online
 * should be kept on the device instead. Anything that is not a verdict on the
 * sale qualifies: no connection, no answer in time, the server busy or
 * failing (5xx, 429, 408), or the first attempt still running. The sale
 * carries its idempotency key, so if the server did record it, the sync gets
 * that sale back rather than making a second. Signed out or locked (401) is
 * not queued: the cashier signs in again first.
 */
export function queueAfterOnlineFailure({ network = false, status = 0, retryAfter = false } = {}) {
  if (status === 401) return false;
  return classify({ network, status, retryAfter }) === 'retry';
}

/** A new outbox entry for a sale payload (which carries its idempotency key). */
export function newEntry(payload, tenantId, now = Date.now()) {
  return {
    key: payload.idempotency_key,
    tenant_id: tenantId,
    payload: { ...payload, offline: true },
    created_at: now,
    attempts: 0,
    next_attempt_at: now,
    last_error: null,
  };
}

/** The entry after a failed attempt that should be retried. */
export function afterRetry(entry, error, now = Date.now(), random = Math.random) {
  const attempts = entry.attempts + 1;
  return { ...entry, attempts, last_error: error || null, next_attempt_at: now + backoffMs(attempts, random) };
}

/**
 * Entries to send now, oldest sale first. Sending stops at the first one not
 * yet due so sales reach the server in the order they were rung up.
 */
export function due(entries, now = Date.now()) {
  const sorted = [...entries].sort((a, b) => a.created_at - b.created_at || (a.key < b.key ? -1 : 1));
  const out = [];
  for (const e of sorted) {
    if (e.next_attempt_at > now) break;
    out.push(e);
  }
  return out;
}

/** When the next queued sale falls due (ms from now), or null for an empty outbox. */
export function nextDueIn(entries, now = Date.now()) {
  if (!entries.length) return null;
  const first = [...entries].sort((a, b) => a.created_at - b.created_at)[0];
  return Math.max(0, first.next_attempt_at - now);
}
