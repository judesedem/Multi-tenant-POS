// US-1202: backups are encrypted at rest with envelope encryption. Each backup
// gets its own random 256-bit data key (AES-256-GCM: confidentiality and
// tamper detection); the data key is stored only wrapped (encrypted) by the
// backup master key, which lives in the vault (BACKUP_ENCRYPTION_KEY). Rotating
// the master key means re-wrapping small data keys, not re-encrypting backups,
// and the storage provider never sees a usable key.
import crypto from 'node:crypto';
import { config } from './config.js';

const MAGIC = Buffer.from('TCB1');

export function masterKey(raw = config.backupKey) {
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)');
    return key;
  }
  // Development only (production requires the key, see config.js).
  return Buffer.from(crypto.hkdfSync('sha256', config.jwtSecret, 'tillcloud', 'backup-master-v1', 32));
}

/** Identifies the master key (not secret), so backups can be matched to the key that wraps them. */
export const keyId = (key = masterKey()) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);

function seal(key, plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  const data = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]);
}
function open(key, sealed) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}

export function encryptBackup(plain, key = masterKey()) {
  const dataKey = crypto.randomBytes(32);
  const bytes = Buffer.concat([MAGIC, seal(dataKey, plain)]);
  const wrappedKey = seal(key, dataKey).toString('base64');
  dataKey.fill(0);
  return { bytes, wrappedKey, keyId: keyId(key), algorithm: 'aes-256-gcm' };
}

export function decryptBackup(bytes, wrappedKey, key = masterKey()) {
  if (!bytes.subarray(0, 4).equals(MAGIC)) throw new Error('Not an encrypted TillCloud backup');
  const dataKey = open(key, Buffer.from(wrappedKey, 'base64'));
  try {
    return open(dataKey, bytes.subarray(4));
  } finally {
    dataKey.fill(0);
  }
}
