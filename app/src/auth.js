import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { adminPool } from './db.js';
import { HttpError, forbidden } from './http.js';
import { can, permissionsFor } from './permissions.js';

export function signToken(payload) {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: config.tokenTtl });
}

/**
 * Authenticates every /api request except the public auth endpoints.
 * Loads the membership fresh from the database on each request so that role
 * changes, deactivations and tenant suspensions take effect immediately.
 */
export async function authenticate(req, _res, next) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Please sign in'));
  let claims;
  try {
    claims = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(new HttpError(401, 'Your session has expired, please sign in again'));
  }

  // A password reset revokes every session issued before it.
  const revoked = (changedAt) => changedAt && claims.iat * 1000 < new Date(changedAt).getTime() - 1000;

  if (claims.scope === 'platform') {
    const { rows } = await adminPool.query(
      'SELECT id, full_name, is_platform_admin, password_changed_at FROM users WHERE id = $1', [claims.uid]);
    if (!rows[0]?.is_platform_admin) return next(new HttpError(401, 'Please sign in'));
    if (revoked(rows[0].password_changed_at)) return next(new HttpError(401, 'Your password was changed, please sign in again'));
    req.auth = { scope: 'platform', userId: rows[0].id, name: rows[0].full_name, isPlatformAdmin: true, permissions: [] };
    return next();
  }

  const { rows } = await adminPool.query(
    `SELECT m.id AS member_id, m.role, m.active, u.id AS user_id, u.full_name, u.is_platform_admin, u.password_changed_at,
            t.id AS tenant_id, t.status, t.subscription_status, t.trial_ends_at
       FROM memberships m
       JOIN users u ON u.id = m.user_id
       JOIN tenants t ON t.id = m.tenant_id
      WHERE m.id = $1 AND t.id = $2`,
    [claims.mid, claims.tid],
  );
  const m = rows[0];
  if (!m || !m.active) return next(new HttpError(401, 'Your account is no longer active in this business'));
  if (revoked(m.password_changed_at)) return next(new HttpError(401, 'Your password was changed, please sign in again'));
  if (m.status === 'suspended') return next(new HttpError(403, 'This business account is suspended. Please contact support.'));

  req.auth = {
    scope: 'tenant',
    tenantId: m.tenant_id,
    memberId: m.member_id,
    userId: m.user_id,
    name: m.full_name,
    role: m.role,
    isPlatformAdmin: m.is_platform_admin,
    permissions: permissionsFor(m.role),
    subscriptionOk: m.subscription_status === 'active' || (m.subscription_status === 'trialing' && new Date(m.trial_ends_at) > new Date()),
  };
  next();
}

export function requireTenant(req, _res, next) {
  if (req.auth?.scope !== 'tenant') return next(forbidden('Sign in to a business first'));
  next();
}

export function requirePermission(permission) {
  return (req, _res, next) => {
    if (req.auth?.scope !== 'tenant' || !can(req.auth.role, permission)) return next(forbidden());
    next();
  };
}

export function requirePlatformAdmin(req, _res, next) {
  if (!req.auth?.isPlatformAdmin) return next(forbidden('Platform administrators only'));
  next();
}

/**
 * Approval for a sensitive action (US-205). If the requester already holds
 * the `approve` permission no PIN is needed. Otherwise a manager or owner
 * enters their PIN at the till. Returns the approving membership id.
 */
export async function resolveApproval(client, req, pin, what) {
  if (can(req.auth.role, 'approve')) return req.auth.memberId;
  if (!pin) throw new HttpError(403, `Manager approval required to ${what}`, { approval_required: true });
  const { rows } = await client.query(
    "SELECT id, role, pin_hash FROM memberships WHERE active AND pin_hash IS NOT NULL AND role IN ('owner', 'manager')",
  );
  for (const row of rows) {
    if (await bcrypt.compare(String(pin), row.pin_hash)) return row.id;
  }
  throw new HttpError(403, 'Approval PIN not recognised', { approval_required: true });
}

// --- PIN lockout (US-204): 5 failed attempts lock PIN login for 5 minutes per tenant.
const pinFailures = new Map();
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 5 * 60 * 1000;

export function pinLockedUntil(tenantId) {
  const entry = pinFailures.get(tenantId);
  if (entry && entry.lockedUntil > Date.now()) return entry.lockedUntil;
  return 0;
}

export function recordPinFailure(tenantId) {
  const entry = pinFailures.get(tenantId) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= PIN_MAX_FAILS) {
    entry.lockedUntil = Date.now() + PIN_LOCK_MS;
    entry.count = 0;
  }
  pinFailures.set(tenantId, entry);
}

export function clearPinFailures(tenantId) {
  pinFailures.delete(tenantId);
}
