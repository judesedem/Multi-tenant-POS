import { state, setToken, tenantKey, restorePlatformToken } from './state.js';

export class ApiError extends Error {
  constructor(status, data) {
    super(data?.error || `Request failed (${status})`);
    this.status = status;
    this.data = data || {};
  }
}

export class NetworkError extends Error {
  constructor() {
    super('No connection to the server');
    this.network = true;
  }
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** A random key; randomUUID needs HTTPS or localhost, getRandomValues works everywhere. */
export const newKey = () => crypto.randomUUID?.() || [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function api(path, { method = 'GET', body, raw = false, idempotencyKey } = {}) {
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
      });
      // The first attempt may still be running on the server: wait for its result.
      if (key && res.status === 409 && res.headers.get('Retry-After') && attempt < 5) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      break;
    } catch {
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
  if (!res.ok) throw new ApiError(res.status, data);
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
  if (value) flushQueue();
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

// ---------------------------------------------------------------- offline sales queue (US-901, US-902)

export function queuedSales() {
  try { return JSON.parse(localStorage.getItem(tenantKey('queue')) || '[]'); } catch { return []; }
}
function saveQueue(q) {
  localStorage.setItem(tenantKey('queue'), JSON.stringify(q));
  window.dispatchEvent(new CustomEvent('pos:queue', { detail: q.length }));
}
export function failedSales() {
  try { return JSON.parse(localStorage.getItem(tenantKey('failed')) || '[]'); } catch { return []; }
}

export function enqueueSale(payload) {
  const q = queuedSales();
  q.push({ ...payload, offline: true });
  saveQueue(q);
}

let flushing = false;
/**
 * Sends queued offline sales oldest first. Each sale carries an idempotency
 * key, so a retry after a dropped response can never create a duplicate.
 */
export async function flushQueue() {
  if (flushing || !state.token || !state.me?.tenant) return;
  flushing = true;
  let sent = 0;
  try {
    let q = queuedSales();
    while (q.length) {
      try {
        await api('/sales', { method: 'POST', body: q[0], idempotencyKey: q[0].idempotency_key });
        sent++;
      } catch (err) {
        // Not a verdict on the sale (offline, rate limited, signed out or locked, server trouble): keep it and try later.
        if (err.network || err.status === 429 || err.status === 401 || err.status >= 500) break;
        // Rejected by the server (e.g. product deleted): park it for a manager.
        const failed = failedSales();
        failed.push({ sale: q[0], error: err.message, at: new Date().toISOString() });
        localStorage.setItem(tenantKey('failed'), JSON.stringify(failed));
      }
      q = queuedSales().slice(1);
      saveQueue(q);
    }
  } finally {
    flushing = false;
  }
  if (sent) window.dispatchEvent(new CustomEvent('pos:synced', { detail: sent }));
}

setInterval(() => { if (queuedSales().length) ping().then((ok) => ok && flushQueue()); }, 20_000);
