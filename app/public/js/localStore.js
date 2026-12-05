// TE-06: the till's local-first data store (docs/adr/0002-local-first-till.md).
//
// The till must keep selling with no connection, survive a reload or a crash
// while offline, and never lose or double a sale. Its data lives in IndexedDB,
// which is transactional, is not limited to localStorage's ~5 MB and is not
// cleared with the session:
//
//   outbox   sales rung up offline, keyed by idempotency key, until the server
//            has them (one record per sale, written before the receipt shows)
//   failed   sales the server refused, kept for a manager
//   kv       snapshots of server data the till reads offline: the catalogue
//            per store, and the signed-in session's /auth/me
//
// Reads are synchronous from an in-memory copy loaded at start-up; every write
// goes to memory and to IndexedDB, and the promise resolves once IndexedDB has
// committed. Other tabs are told about changes (BroadcastChannel) and reload
// what changed. Where IndexedDB is unavailable (some private windows) the same
// data is kept in localStorage instead.

const DB_NAME = 'tillcloud';
const DB_VERSION = 1;
const STORES = ['outbox', 'failed', 'kv'];
const KEY_PATH = { outbox: 'key', failed: 'key', kv: 'id' };

const mem = { outbox: new Map(), failed: new Map(), kv: new Map() };
let db = null;
let backend = 'memory';
let opening = null;
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tillcloud-store') : null;

function req(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      for (const name of STORES) {
        if (!d.objectStoreNames.contains(name)) {
          const s = d.createObjectStore(name, { keyPath: KEY_PATH[name] });
          if (name !== 'kv') s.createIndex('tenant_id', 'tenant_id');
        }
      }
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
  });
}

async function loadStore(name) {
  const map = new Map();
  if (backend === 'indexeddb') {
    const rows = await req(db.transaction(name).objectStore(name).getAll());
    for (const row of rows) map.set(row[KEY_PATH[name]], row);
  } else if (backend === 'localstorage') {
    try {
      for (const row of JSON.parse(localStorage.getItem(`pos.store.${name}`) || '[]')) map.set(row[KEY_PATH[name]], row);
    } catch { /* unreadable: start empty */ }
  }
  mem[name] = map;
}

async function persist(name, puts = [], deletes = []) {
  if (backend === 'indexeddb') {
    const t = db.transaction(name, 'readwrite');
    const s = t.objectStore(name);
    for (const row of puts) s.put(row);
    for (const key of deletes) s.delete(key);
    await new Promise((resolve, reject) => {
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('IndexedDB write aborted'));
    });
  } else if (backend === 'localstorage') {
    localStorage.setItem(`pos.store.${name}`, JSON.stringify([...mem[name].values()]));
  }
  channel?.postMessage({ store: name });
}

/**
 * Moves what earlier versions kept in localStorage (pos.<tenant>.queue,
 * .failed, .catalog) into the store, once. Queued sales keep their keys, so a
 * sale that was already sent is still recognised by the server.
 */
async function migrateLegacy() {
  const puts = { outbox: [], failed: [], kv: [] };
  const remove = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const m = /^pos\.([0-9a-f-]{36})\.(queue|failed|catalog)$/.exec(k || '');
    if (!m) continue;
    const [, tenantId, kind] = m;
    let value;
    try { value = JSON.parse(localStorage.getItem(k)); } catch { value = null; }
    if (kind === 'queue' && Array.isArray(value)) {
      value.forEach((p, n) => p?.idempotency_key && puts.outbox.push({
        key: p.idempotency_key, tenant_id: tenantId, payload: { ...p, offline: true },
        created_at: Date.parse(p.sold_at) || Date.now() + n, attempts: 0, next_attempt_at: 0, last_error: null }));
    } else if (kind === 'failed' && Array.isArray(value)) {
      value.forEach((f) => f?.sale?.idempotency_key && puts.failed.push({
        key: f.sale.idempotency_key, tenant_id: tenantId, sale: f.sale, error: f.error, at: f.at }));
    } else if (kind === 'catalog' && Array.isArray(value)) {
      // The old cache did not say which store it was for: keep it as the fallback.
      puts.kv.push({ id: `catalog:${tenantId}:legacy`, value, saved_at: 0 });
    }
    remove.push(k);
  }
  for (const name of STORES) {
    if (!puts[name].length) continue;
    for (const row of puts[name]) if (!mem[name].has(row[KEY_PATH[name]])) mem[name].set(row[KEY_PATH[name]], row);
    await persist(name, puts[name]);
  }
  for (const k of remove) localStorage.removeItem(k);
}

/** Opens the store and loads it into memory. Call (and await) before reading. */
export function openStore() {
  if (opening) return opening;
  opening = (async () => {
    try {
      if (typeof indexedDB === 'undefined') throw new Error('no IndexedDB');
      db = await openDb();
      backend = 'indexeddb';
      db.onversionchange = () => { db.close(); location.reload(); };
    } catch {
      try { localStorage.setItem('pos.store.probe', '1'); localStorage.removeItem('pos.store.probe'); backend = 'localstorage'; } catch { backend = 'memory'; }
    }
    for (const name of STORES) await loadStore(name);
    await migrateLegacy().catch(() => {});
    // Ask the browser not to evict the till's data under storage pressure.
    navigator.storage?.persist?.().catch(() => {});
    return backend;
  })();
  return opening;
}

channel?.addEventListener('message', async (e) => {
  if (!STORES.includes(e.data?.store) || !opening) return;
  await opening;
  await loadStore(e.data.store);
  if (e.data.store === 'outbox') window.dispatchEvent(new CustomEvent('pos:queue', { detail: null }));
});

export const storeBackend = () => backend;

// ---------------------------------------------------------------- outbox

export function outboxFor(tenantId) {
  return [...mem.outbox.values()].filter((e) => e.tenant_id === tenantId).sort((a, b) => a.created_at - b.created_at);
}
export async function putOutbox(entry) {
  mem.outbox.set(entry.key, entry);
  await persist('outbox', [entry]);
}
export async function deleteOutbox(key) {
  mem.outbox.delete(key);
  await persist('outbox', [], [key]);
}
/** Re-reads the outbox from disk (another tab may have sent some of it). */
export async function reloadOutbox() {
  await loadStore('outbox');
}

// ---------------------------------------------------------------- failed

export function failedFor(tenantId) {
  return [...mem.failed.values()].filter((f) => f.tenant_id === tenantId).sort((a, b) => (a.at < b.at ? -1 : 1));
}
export async function putFailed(record) {
  mem.failed.set(record.key, record);
  await persist('failed', [record]);
}
export async function clearFailed(tenantId) {
  const keys = failedFor(tenantId).map((f) => f.key);
  for (const k of keys) mem.failed.delete(k);
  await persist('failed', [], keys);
}

// ---------------------------------------------------------------- snapshots

export function getSnapshot(id) {
  return mem.kv.get(id)?.value ?? null;
}
export async function setSnapshot(id, value) {
  const row = { id, value, saved_at: Date.now() };
  mem.kv.set(id, row);
  await persist('kv', [row]);
}
export async function deleteSnapshot(id) {
  mem.kv.delete(id);
  await persist('kv', [], [id]);
}
