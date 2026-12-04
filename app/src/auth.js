import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { adminPool } from './db.js';
import { HttpError, forbidden } from './http.js';
import { DISCOUNT_LIMIT_PCT, PERMISSIONS, needsMfa, permissionsFor, sqlHasPermission, sqlHasPermissionParams } from './permissions.js';

export function signToken(payload) {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: `${config.sessionHours}h` });
}

const PLATFORM_IDLE_MINUTES = 30;
// While a session must finish setting up two-factor sign-in, only these work.
const MFA_SETUP_PATHS = ['/api/auth/me', '/api/auth/logout', '/api/auth/mfa/', '/api/auth/sessions'];

/**
 * US-207: every sign-in is a row in `sessions`; the token only carries its id.
 * That lets a session lock after inactivity, end at its absolute expiry, or be
 * revoked (sign out, password reset, owner action) with immediate effect.
 */
export async function createSession(req, { userId, tenantId = null, memberId = null, scope, method, mfa = false }) {
  const row = (await adminPool.query(
    `INSERT INTO sessions (user_id, tenant_id, member_id, scope, method, mfa, user_agent, ip, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(hours => $9)) RETURNING id`,
    [userId, tenantId, memberId, scope, method, mfa, String(req.get('user-agent') || '').slice(0, 200),
      String(req.ip || ''), config.sessionHours])).rows[0];
  return signToken(scope === 'tenant'
    ? { scope, sid: row.id, uid: userId, tid: tenantId, mid: memberId }
    : { scope, sid: row.id, uid: userId });
}

export function revokeSessions(where, params, reason) {
  return adminPool.query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $${params.length + 1}
      WHERE revoked_at IS NULL AND ${where}`, [...params, reason]);
}

/**
 * Authenticates every /api request except the public auth endpoints.
 * Loads the session and membership fresh on each request so that sign-outs,
 * role changes, deactivations and suspensions take effect immediately.
 * With allowLocked, a session locked by inactivity is accepted (only for
 * unlocking it with a PIN).
 */
export function authenticate(req, res, next) {
  return authenticateWith(req, res, next, false);
}
export function authenticateAllowLocked(req, res, next) {
  return authenticateWith(req, res, next, true);
}
/**
 * For automatic background calls (the register heartbeat, US-904): accepted
 * while the screen is locked, and never counted as someone using the device,
 * so it cannot keep a session from locking.
 */
export function authenticateBackground(req, res, next) {
  return authenticateWith(req, res, next, true, true);
}

async function authenticateWith(req, res, next, allowLocked, background = false) {
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new HttpError(401, 'Please sign in'));
  let claims;
  try {
    claims = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(new HttpError(401, 'Your session has expired, please sign in again'));
  }
  if (!claims.sid || !['tenant', 'platform'].includes(claims.scope)) return next(new HttpError(401, 'Please sign in'));

  const session = (await adminPool.query(
    `SELECT s.*, t.idle_lock_minutes, extract(epoch FROM now() - s.last_seen_at) AS idle_seconds
       FROM sessions s LEFT JOIN tenants t ON t.id = s.tenant_id WHERE s.id = $1`, [claims.sid])).rows[0];
  if (!session || session.revoked_at || new Date(session.expires_at) <= new Date()) {
    return next(new HttpError(401, 'You have been signed out. Please sign in again.', { session_ended: true }));
  }
  const idleMinutes = session.scope === 'platform' ? PLATFORM_IDLE_MINUTES : session.idle_lock_minutes;
  // Impersonation sessions are short and have no PIN to unlock with, so they never idle-lock.
  const locked = !session.impersonation_id && Number(session.idle_seconds) > idleMinutes * 60;
  if (locked && session.scope === 'platform') {
    await revokeSessions('id = $1', [session.id], 'idle');
    return next(new HttpError(401, 'Signed out after inactivity. Please sign in again.', { session_ended: true }));
  }
  if (locked && !allowLocked) {
    return next(new HttpError(401, 'Locked after inactivity. Enter your PIN to continue.', { locked: true }));
  }
  // Record activity at most every 30 seconds to keep writes down.
  if (!locked && !background && Number(session.idle_seconds) > 30) {
    await adminPool.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [session.id]);
  }

  if (session.scope === 'platform') {
    const { rows } = await adminPool.query('SELECT id, full_name, is_platform_admin FROM users WHERE id = $1', [session.user_id]);
    if (!rows[0]?.is_platform_admin) return next(new HttpError(401, 'Please sign in'));
    req.auth = { scope: 'platform', sessionId: session.id, userId: rows[0].id, name: rows[0].full_name,
      isPlatformAdmin: true, permissions: [], locked };
    return next();
  }

  const { rows } = await adminPool.query(
    `SELECT m.id AS member_id, m.role, m.role_id, m.active, m.store_ids, u.id AS user_id, u.full_name, u.is_platform_admin, u.totp_enabled_at,
            t.id AS tenant_id, t.status, t.subscription_status, t.trial_ends_at, t.require_mfa, t.closed_at,
            r.name AS custom_role_name, r.permissions AS custom_permissions, r.discount_limit_pct AS custom_discount_limit
       FROM memberships m
       JOIN users u ON u.id = m.user_id
       JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN roles r ON r.id = m.role_id
      WHERE m.id = $1 AND t.id = $2`,
    [session.member_id, session.tenant_id],
  );
  const m = rows[0];
  if (!m || !m.active) return next(new HttpError(401, 'Your account is no longer active in this business'));
  if (m.status === 'suspended') return next(new HttpError(403, 'This business account is suspended. Please contact support.'));
  // US-106: a closed business: owners may only export their data or reopen it.
  if (m.closed_at) {
    if (m.role !== 'owner') return next(new HttpError(403, 'This business has been closed.', { account_closed: true }));
    const path = req.originalUrl.split('?')[0];
    if (!['/api/account/', '/api/auth/'].some((p) => path.startsWith(p))) {
      return next(new HttpError(403, 'This business is closed. Reopen it in Settings to use it again.', { account_closed: true }));
    }
  }

  // US-206: owners and managers of a business that requires two-factor
  // sign-in must set it up before doing anything else.
  // US-203: a custom role's permissions are read on every request, so editing
  // the role changes what its holders can do straight away.
  const permissions = m.role === 'custom'
    ? (m.custom_permissions || []).filter((p) => PERMISSIONS[p])
    : permissionsFor(m.role);
  // US-1302: a support agent signed in as this person.
  let impersonation = null;
  if (session.impersonation_id) {
    impersonation = (await adminPool.query('SELECT id, admin_name, reason, expires_at FROM impersonations WHERE id = $1 AND ended_at IS NULL',
      [session.impersonation_id])).rows[0];
    if (!impersonation) return next(new HttpError(401, 'The support session has ended.', { session_ended: true }));
    const refused = impersonationRefuses(req.method, req.originalUrl);
    // Every request is recorded, including refused ones.
    res.on('finish', () => {
      adminPool.query('INSERT INTO impersonation_actions (impersonation_id, method, path, status) VALUES ($1, $2, $3, $4)',
        [impersonation.id, req.method, req.originalUrl.slice(0, 300), res.statusCode]).catch((err) => console.error('[impersonation] log failed', err));
    });
    if (refused) return next(new HttpError(403, `Support sessions cannot ${refused}. Ask the business to do this themselves.`));
  }
  const mfaSetupRequired = !impersonation && session.method !== 'sso' && m.require_mfa && needsMfa(permissions) && !m.totp_enabled_at;
  if (mfaSetupRequired && !MFA_SETUP_PATHS.some((p) => req.originalUrl.startsWith(p))) {
    return next(new HttpError(403, 'Your business requires two-factor sign-in. Set it up to continue.', { mfa_setup_required: true }));
  }

  req.auth = {
    scope: 'tenant',
    sessionId: session.id,
    sessionMethod: session.method,
    locked,
    tenantId: m.tenant_id,
    memberId: m.member_id,
    userId: m.user_id,
    name: impersonation ? `${impersonation.admin_name} (support) as ${m.full_name}` : m.full_name,
    impersonation,
    impersonationId: impersonation?.id || null,
    role: m.role,
    roleId: m.role_id,
    // US-1401: the stores this person may see (null: all). Owners always see everything.
    storeIds: m.role === 'owner' || !m.store_ids?.length ? null : m.store_ids,
    roleName: m.role === 'custom' ? m.custom_role_name : m.role,
    discountLimitPct: m.role === 'custom' ? m.custom_discount_limit : (DISCOUNT_LIMIT_PCT[m.role] ?? 0),
    isPlatformAdmin: m.is_platform_admin,
    mfaEnabled: Boolean(m.totp_enabled_at),
    mfaSetupRequired,
    permissions,
    // US-1105: a past-due business keeps selling while dunning retries the charge.
    subscriptionOk: ['active', 'past_due'].includes(m.subscription_status)
      || (m.subscription_status === 'trialing' && new Date(m.trial_ends_at) > new Date()),
    subscriptionStatus: m.subscription_status,
  };
  next();
}

// US-1302: what a support agent may not do while signed in as someone, as
// [method or '*', path prefix, what it is]. These are the things that would
// let support take over the account or move money or data out of it.
const IMPERSONATION_REFUSED = [
  ['*', '/api/auth/', 'change sign-in, passwords, two-factor or sessions'],
  ['!GET', '/api/billing', 'change the plan or pay'],
  ['!GET', '/api/api-keys', 'create or revoke API keys'],
  ['!GET', '/api/webhook-endpoints', 'change webhooks'],
  ['!GET', '/api/staff', 'add or change staff'],
  ['!GET', '/api/data-requests', 'handle privacy requests'],
  ['GET', '/api/data-requests/', 'download personal data'],
  ['GET', '/api/customers/export/', 'export customer lists'],
];
const IMPERSONATION_ALLOWED = ['/api/auth/me', '/api/auth/impersonation/end', '/api/auth/logout'];
export function impersonationRefuses(method, url) {
  const path = url.split('?')[0];
  if (IMPERSONATION_ALLOWED.includes(path)) return null;
  const hit = IMPERSONATION_REFUSED.find(([m, prefix]) => path.startsWith(prefix)
    && (m === '*' || (m === '!GET' ? method !== 'GET' : method === m))
    && !(m === 'GET' && prefix === '/api/data-requests/' && !path.endsWith('/export')));
  return hit ? hit[2] : null;
}

export function requireTenant(req, _res, next) {
  if (req.auth?.scope !== 'tenant') return next(forbidden('Sign in to a business first'));
  next();
}

export function requirePermission(permission) {
  return (req, _res, next) => {
    if (req.auth?.scope !== 'tenant' || !req.auth.permissions.includes(permission)) return next(forbidden());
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
  if (req.auth.permissions.includes('approve')) return req.auth.memberId;
  if (!pin) throw new HttpError(403, `Manager approval required to ${what}`, { approval_required: true });
  // Anyone whose role (built-in or custom) includes "approve" can approve.
  const { rows } = await client.query(
    `SELECT m.id, m.pin_hash FROM memberships m WHERE m.active AND m.pin_hash IS NOT NULL AND ${sqlHasPermission('m', 1)}`,
    sqlHasPermissionParams('approve'),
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
