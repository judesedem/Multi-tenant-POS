import { state, setToken, restorePlatformToken, tenantKey } from './state.js';
import { outboxFor, putOutbox, deleteOutbox, reloadOutbox, failedFor, putFailed, clearFailed } from './localStore.js';
import { newEntry, classify, afterRetry, due, nextDueIn } from '../shared/outbox.js';

export class ApiError extends Error {
  constructor(status, data, retryAfter = false) {
    super(data?.error || `Request failed (${status})`);
    this.status = status;
    this.data = data || {};
    this.retryAfter = retryAfter;
  }
}

export class NetworkError extends Error {
  constructor({ timedOut = false } = {}) {
    super(timedOut ? 'The server did not answer in time' : 'No connection to the server');
    this.network = true;
    this.timedOut = timedOut;
  }
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** A random key; randomUUID needs HTTPS or localhost, getRandomValues works everywhere. */
export const newKey = () => crypto.randomUUID?.() || [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function api(path, { method = 'GET', body, raw = false, idempotencyKey, timeoutMs } = {}) {
  // TE-03: every write carries an Idempotency-Key. If the network drops the
  // response, the write is retried with the same key and the server answers
  // with the first result instead of doing it again.
  const write = WRITES.has(method);
  const key = write ? idempotencyKey || newKey() : null;
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`/api${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // F3: a caller that cannot wait (the till at checkout) gives up after timeoutMs.
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
      // The first attempt may still be running on the server: wait for its result.
      if (key && res.status === 409 && res.headers.get('Retry-After') && attempt < 5) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      break;
    } catch (err) {
      // No answer in time: the server is reachable but stuck. Don't retry here; the caller decides.
      if (err?.name === 'TimeoutError') throw new NetworkError({ timedOut: true });
      if (write && attempt < 2) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        continue;
      }
      setOnline(false);
      throw new NetworkError();
    }
  }
  setOnline(true);
  if (raw && res.ok) return res;
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  const authCall = ['/auth/login', '/auth/pin', '/auth/mfa/verify', '/auth/logout'].some((p) => path.startsWith(p));
  if (res.status === 401 && state.token && !authCall) {
    if (data.locked) {
      // US-207: idle lock. Keep the token: it can still be unlocked with a PIN.
      window.dispatchEvent(new CustomEvent('pos:locked'));
    } else if (restorePlatformToken()) {
      // US-1302: the support session ran out; back to the platform console.
      location.hash = '#/platform';
      location.reload();
    } else {
      setToken(null);
      window.dispatchEvent(new CustomEvent('pos:signed-out'));
    }
  }
  if (res.status === 403 && data.mfa_setup_required) window.dispatchEvent(new CustomEvent('pos:mfa-setup'));
  if (!res.ok) throw new ApiError(res.status, data, Boolean(res.headers.get('Retry-After')));
  return data;
}

/** Download a CSV report with the auth header. */
export async function download(path, filename) {
  const res = await api(path, { raw: true });
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- connectivity

function setOnline(value) {
  if (state.online === value) return;
  state.online = value;
  window.dispatchEvent(new CustomEvent('pos:network', { detail: value }));
  // Back online: send at once rather than waiting out the backoff.
  if (value) flushQueue({ now: true });
}
window.addEventListener('online', () => { ping(); });
window.addEventListener('offline', () => setOnline(false));

export async function ping() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    setOnline(res.ok);
  } catch {
    setOnline(false);
  }
  return state.online;
}

// ---------------------------------------------------------------- offline sales outbox (US-901, US-902, TE-06)
//
// Sales rung up offline wait in the local store's outbox (IndexedDB) until the
// server has them. Each carries its idempotency key, so a retry after a lost
// response can never make a duplicate. Retries back off exponentially (2 s up
// to 5 min, with jitter) and only one tab sends at a time.

export function queuedSales() {
  return state.me?.tenant ? outboxFor(state.me.tenant.id).map((e) => e.payload) : [];
}
export function failedSales() {
  return state.me?.tenant ? failedFor(state.me.tenant.id) : [];
}
export async function discardFailedSales() {
  if (state.me?.tenant) await clearFailed(state.me.tenant.id);
}

/** Keeps a sale on this device until it syncs. Resolves once it is safely stored. */
export async function enqueueSale(payload) {
  await putOutbox(newEntry(payload, state.me.tenant.id));
  window.dispatchEvent(new CustomEvent('pos:queue', { detail: queuedSales().length }));
  scheduleFlush();
}

let flushing = false;
let timer = null;

/** Sends what is due now, then sleeps until the next queued sale falls due. */
function scheduleFlush() {
  clearTimeout(timer);
  timer = null;
  const tenantId = state.me?.tenant?.id;
  const wait = tenantId ? nextDueIn(outboxFor(tenantId)) : null;
  if (wait === null) return;
  // A failed attempt backs the entry off, so this does not spin while offline.
  timer = setTimeout(() => flushQueue(), Math.max(wait, 1000));
}

/** Runs fn holding the device-wide sync lock, so two tabs never send the same outbox at once. */
function withSyncLock(fn) {
  if (navigator.locks?.request) return navigator.locks.request('tillcloud-sync', { ifAvailable: true }, (lock) => (lock ? fn() : null));
  return fn();
}

/** Sends queued offline sales that are due (all of them with now), oldest first. */
export async function flushQueue({ now = false } = {}) {
  if (flushing || !state.token || !state.me?.tenant) return;
  flushing = true;
  const tenantId = state.me.tenant.id;
  let sent = 0;
  try {
    await withSyncLock(async () => {
      await reloadOutbox();
      for (const entry of due(outboxFor(tenantId), now ? Infinity : Date.now())) {
        let verdict;
        let error = null;
        try {
          await api('/sales', { method: 'POST', body: entry.payload, idempotencyKey: entry.key });
          verdict = 'synced';
        } catch (err) {
          error = err.message;
          verdict = classify({ network: err.network, status: err.status, retryAfter: err.retryAfter });
        }
        if (verdict === 'synced') {
          await deleteOutbox(entry.key);
          sent++;
        } else if (verdict === 'park') {
          // Refused by the server (e.g. no open shift): park it for a manager so the rest can sync.
          await putFailed({ key: entry.key, tenant_id: tenantId, sale: entry.payload, error, at: new Date().toISOString() });
          await deleteOutbox(entry.key);
        } else {
          // Not a verdict on the sale: keep it, in order, and back off.
          await putOutbox(afterRetry(entry, error));
          break;
        }
      }
    });
  } finally {
    flushing = false;
    window.dispatchEvent(new CustomEvent('pos:queue', { detail: queuedSales().length }));
    scheduleFlush();
  }
  if (sent) window.dispatchEvent(new CustomEvent('pos:synced', { detail: sent }));
}

// US-402: removed basket lines are kept on the device until the server has them.
let sendingRemovals = false;
const readRemovals = () => JSON.parse(localStorage.getItem(tenantKey('removals')) || '[]');
export function recordRemoval(removal) {
  localStorage.setItem(tenantKey('removals'), JSON.stringify([...readRemovals(), removal].slice(-500)));
  flushRemovals();
}
export async function flushRemovals() {
  if (sendingRemovals) return;
  const batch = readRemovals().slice(0, 100);
  if (!batch.length) return;
  sendingRemovals = true;
  try {
    await api('/sales/line-removals', { method: 'POST', body: { removals: batch } });
    localStorage.setItem(tenantKey('removals'), JSON.stringify(readRemovals().slice(batch.length)));
  } catch (err) {
    // A refusal will not change on retry; anything else is tried again later.
    if (err.status === 400) localStorage.setItem(tenantKey('removals'), JSON.stringify(readRemovals().slice(batch.length)));
  } finally {
    sendingRemovals = false;
  }
}
