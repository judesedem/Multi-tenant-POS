// Single-use tokens sent by email (password reset, email verification). Only a
// SHA-256 hash is stored, so a database leak does not expose working links.
import crypto from 'node:crypto';

const TABLES = { reset: 'password_resets', verify: 'email_verifications', invite: 'staff_invites' };

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** Creates a token for the user, replacing any earlier one of the same kind. */
export async function issueToken(client, kind, userId, minutes) {
  const table = TABLES[kind];
  const token = crypto.randomBytes(32).toString('hex');
  await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
  await client.query(
    `INSERT INTO ${table} (user_id, token_hash, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [userId, hash(token), minutes]);
  return token;
}

/** Marks the token used and returns its user id, or null if invalid, used or expired. */
export async function consumeToken(client, kind, token) {
  if (!/^[a-f0-9]{64}$/.test(String(token))) return null;
  const table = TABLES[kind];
  const row = (await client.query(
    `UPDATE ${table} SET used_at = now()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
    [hash(token)])).rows[0];
  if (!row) return null;
  await client.query(`DELETE FROM ${table} WHERE user_id = $1 AND used_at IS NULL`, [row.user_id]);
  return row.user_id;
}

/** In-memory throttle so email endpoints cannot be used to flood an inbox. */
const hits = new Map();
export function throttled(key, limit, windowMs = 15 * 60 * 1000) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10000) hits.clear();
  return recent.length > limit;
}
