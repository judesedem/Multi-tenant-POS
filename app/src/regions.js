// US-1404: data regions. A business is pinned to a region at creation. A
// deployment serves the regions listed in SERVED_REGIONS (in production, one
// deployment and database per region); sign-ups for any other region are
// sent to that region's address and nothing is stored here. Backups are
// written only to the backup storage of the business's own region.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { adminPool, withTenant } from './db.js';
import { HttpError, badRequest } from './http.js';
import { exportData } from './routes/account.js';
import { encryptBackup, decryptBackup } from './backupCrypto.js';

export const servedRegions = () => (process.env.SERVED_REGIONS || 'af-south,eu-central,us-east')
  .split(',').map((s) => s.trim()).filter(Boolean);
export const defaultRegion = () => process.env.DEFAULT_REGION || servedRegions()[0];

export async function listRegions() {
  const served = servedRegions();
  return (await adminPool.query('SELECT code, name, location, app_url, backup_location FROM regions WHERE active ORDER BY sort_order')).rows
    .map((r) => ({ ...r, served_here: served.includes(r.code) }));
}

/** The region for a new business; a region served elsewhere answers 421 with its address. */
export async function regionForSignup(client, code) {
  const want = code ? String(code) : defaultRegion();
  const r = (await client.query('SELECT * FROM regions WHERE code = $1 AND active', [want])).rows[0];
  if (!r) throw badRequest('Choose one of the data regions offered');
  if (!servedRegions().includes(r.code)) {
    throw new HttpError(421, `Businesses in ${r.name} are created at ${r.app_url}`, { region: r.code, app_url: r.app_url });
  }
  return r.code;
}

// Backup storage. Each region has its own bucket; stands in for object storage
// (S3, GCS…) and refuses any write whose bucket is not in the business's region.
export const backupStore = {
  objects: new Map(),
  failNext: 0,
  async put(region, location, key, bytes) {
    if (this.failNext > 0) { this.failNext--; throw new Error('Backup storage did not accept the upload (simulated)'); }
    const expected = (await adminPool.query('SELECT backup_location FROM regions WHERE code = $1', [region])).rows[0]?.backup_location;
    if (!expected || location !== expected) throw new Error(`Refused: ${location} is not backup storage in ${region}`);
    this.objects.set(`${location}/${key}`, bytes);
  },
  delete(location, key) { this.objects.delete(`${location}/${key}`); },
  get(location, key) { return this.objects.get(`${location}/${key}`) || null; },
};

/** Backs one business up to its region's storage. */
export async function backupTenant(tenantId) {
  const t = (await adminPool.query(
    'SELECT t.id, t.slug, t.region_code, r.backup_location FROM tenants t JOIN regions r ON r.code = t.region_code WHERE t.id = $1', [tenantId])).rows[0];
  if (!t) return null;
  const key = `${t.region_code}/${t.id}/${new Date().toISOString().replace(/[:.]/g, '-')}.json.gz.enc`;
  try {
    if (!servedRegions().includes(t.region_code)) throw new Error(`This deployment does not serve ${t.region_code}`);
    const data = await withTenant(t.id, (c) => exportData(c));
    const rows = Object.values(data).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
    // US-1202: encrypted before it leaves this process; storage only ever holds ciphertext.
    const sealed = encryptBackup(zlib.gzipSync(JSON.stringify(data)));
    const bytes = sealed.bytes;
    await backupStore.put(t.region_code, t.backup_location, key, bytes);
    return (await adminPool.query(
      `INSERT INTO tenant_backups (tenant_id, region_code, location, object_key, size_bytes, sha256, row_count, status, encryption, key_id, wrapped_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'completed', $8, $9, $10) RETURNING *`,
      [t.id, t.region_code, t.backup_location, key, bytes.length, crypto.createHash('sha256').update(bytes).digest('hex'), rows,
        sealed.algorithm, sealed.keyId, sealed.wrappedKey])).rows[0];
  } catch (err) {
    return (await adminPool.query(
      `INSERT INTO tenant_backups (tenant_id, region_code, location, object_key, status, error)
       VALUES ($1, $2, $3, $4, 'failed', $5) RETURNING *`, [t.id, t.region_code, t.backup_location, key, String(err.message).slice(0, 300)])).rows[0];
  }
}

/** Hourly: backs up each business not backed up in the last day; expires backups after 30 days. */
export async function runBackups() {
  const out = { completed: 0, failed: 0, expired: 0 };
  const expired = (await adminPool.query(
    "UPDATE tenant_backups SET status = 'expired' WHERE status = 'completed' AND expires_at < now() RETURNING location, object_key")).rows;
  for (const b of expired) backupStore.delete(b.location, b.object_key);
  out.expired = expired.length;
  const due = (await adminPool.query(
    `SELECT t.id FROM tenants t
      WHERE t.region_code = ANY ($1) AND t.closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM tenant_backups b WHERE b.tenant_id = t.id AND b.status = 'completed' AND b.created_at > now() - interval '1 day')
      ORDER BY t.created_at`, [servedRegions()])).rows;
  for (const t of due) (await backupTenant(t.id))?.status === 'completed' ? out.completed++ : out.failed++;
  return out;
}

/** US-1202: reads a backup back: checks its checksum, decrypts it and returns the business's data. */
export async function readBackup(backupId) {
  const b = (await adminPool.query('SELECT * FROM tenant_backups WHERE id = $1', [backupId])).rows[0];
  if (!b || b.status !== 'completed') throw new Error('No completed backup with that id');
  const bytes = backupStore.get(b.location, b.object_key);
  if (!bytes) throw new Error('The backup object is missing from storage');
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== b.sha256) throw new Error('The backup object does not match its checksum');
  const plain = b.encryption ? decryptBackup(bytes, b.wrapped_key) : bytes;
  return JSON.parse(zlib.gunzipSync(plain).toString('utf8'));
}
