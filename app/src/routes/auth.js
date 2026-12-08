import { Router } from 'express';
import { endImpersonation } from '../impersonation.js';
import { featuresFor } from '../flags.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { sendMail } from '../mailer.js';
import { issueToken, consumeToken, throttled } from '../emailTokens.js';
import { adminPool, withAdmin, withTenant } from '../db.js';
import { authenticate, authenticateAllowLocked, createSession, revokeSessions, pinLockedUntil, recordPinFailure,
  clearPinFailures, requireTenant } from '../auth.js';
import { decryptSecret, encryptSecret, hashRecoveryCode, newRecoveryCodes, newSecret, otpauthUri, qrSvg, verifyTotp,
  base32 } from '../mfa.js';
import { HttpError, badRequest, audit, tx } from '../http.js';
import { provisionTenant } from '../provision.js';
import { ssoRequiredFor } from '../sso.js';
import { SENSITIVE_BUILTIN_ROLES, SENSITIVE_PERMISSIONS } from '../permissions.js';

const router = Router();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const tenantSession = (req, m, method, mfa = false) =>
  createSession(req, { userId: m.user_id, tenantId: m.tenant_id, memberId: m.member_id, scope: 'tenant', method, mfa });

/**
 * Last step of every password sign-in. People with two-factor sign-in get a
 * short-lived challenge token instead of a session (US-206).
 */
async function finishSignIn(req, user, m) {
  // US-1403: staff of a business that requires single sign-on cannot use a password.
  if (m && await ssoRequiredFor(m.tenant_id, user.email, m.base_role)) {
    throw new HttpError(403, 'Your business signs in with single sign-on. Use "Sign in with SSO".', { sso_required: true });
  }
  if (user.totp_enabled_at) {
    const challenge = m ? { scope: 'mfa', uid: user.id, tid: m.tenant_id, mid: m.member_id } : { scope: 'mfa', uid: user.id };
    return { mfa_required: true, mfa_token: jwt.sign(challenge, config.jwtSecret, { expiresIn: '5m' }) };
  }
  if (!m) return { token: await createSession(req, { userId: user.id, scope: 'platform', method: 'password' }) };
  return { token: await tenantSession(req, m, 'password') };
}

// US-101 / US-102: self-serve sign-up with setup details in one request.
router.post('/signup', async (req, res) => {
  const result = await withAdmin(async (client) => {
    const r = await provisionTenant(client, req.body || {});
    if (!r.emailVerified) {
      const user = (await client.query('SELECT id, email, full_name FROM users WHERE id = $1', [r.userId])).rows[0];
      await sendVerification(client, user);
    }
    return r;
  });
  if (!result.emailVerified) {
    return res.status(201).json({ verify_required: true, email: String(req.body.email).trim().toLowerCase(), register_id: result.registerId });
  }
  // An existing, confirmed login added another business.
  const user = (await adminPool.query('SELECT id, totp_enabled_at FROM users WHERE id = $1', [result.userId])).rows[0];
  res.status(201).json({
    ...(await finishSignIn(req, user, { user_id: result.userId, tenant_id: result.tenant.id, member_id: result.memberId })),
    register_id: result.registerId,
  });
});

// Email + password login. If the person belongs to several businesses and did
// not name one, the response lists them so the client can ask.
router.post('/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const slug = String(req.body?.tenant_slug || '').trim().toLowerCase();
  const user = (await adminPool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
  // Compare against a dummy hash when the user is unknown to keep timing similar.
  const ok = await bcrypt.compare(password, user?.password_hash || DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, 'Email or password is incorrect');
  if (!user.email_verified_at) throw unverified();

  const { rows } = await adminPool.query(
    `SELECT m.id AS member_id, m.tenant_id, m.user_id, coalesce(r.name, m.role) AS role, m.role AS base_role, t.slug, t.name, t.status,
            t.closed_at
       FROM memberships m JOIN tenants t ON t.id = m.tenant_id LEFT JOIN roles r ON r.id = m.role_id
      WHERE m.user_id = $1 AND m.active ORDER BY t.name`,
    [user.id],
  );

  if (slug) {
    const m = rows.find((r) => r.slug === slug);
    if (!m) throw new HttpError(401, 'You are not a member of that business');
    if (m.status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
    if (m.closed_at && m.base_role !== 'owner') throw new HttpError(403, 'This business has been closed.');
    return res.json(await finishSignIn(req, user, m));
  }
  if (rows.length === 1 && !user.is_platform_admin) {
    if (rows[0].status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
    if (rows[0].closed_at && rows[0].base_role !== 'owner') throw new HttpError(403, 'This business has been closed.');
    return res.json(await finishSignIn(req, user, rows[0]));
  }
  if (rows.length === 0 && user.is_platform_admin) {
    return res.json(await finishSignIn(req, user, null));
  }
  res.json({
    choose: rows.map((r) => ({ slug: r.slug, name: r.name, role: r.role, status: r.status })),
    platform_admin: user.is_platform_admin,
  });
});

// ---------------------------------------------------------------- password reset

// Always gives the same answer, whether or not the email has an account, so
// it cannot be used to find out who is a customer.
router.post('/forgot', async (req, res) => {
  const email = emailFrom(req);
  if (throttled(`ip:${req.ip}`, 20)) throw new HttpError(429, 'Too many requests. Please try again in a few minutes.');
  const reply = { ok: true, message: 'If an account exists for that email, we have sent a link to reset the password.' };
  if (throttled(`forgot:${email}`, 3)) return res.json(reply);

  const user = (await adminPool.query('SELECT id, full_name, email FROM users WHERE email = $1', [email])).rows[0];
  if (user) {
    const token = await withAdmin((client) => issueToken(client, 'reset', user.id, config.passwordResetMinutes));
    await sendMail({
      to: user.email,
      subject: 'Reset your TillCloud password',
      text: `Hi ${user.full_name},\n\nSomeone asked to reset the password for this email address.\n`
        + `Open this link within ${config.passwordResetMinutes} minutes to choose a new password:\n\n`
        + `${config.appUrl}/#/reset/${token}\n\n`
        + 'If it was not you, ignore this email. Your password has not changed.',
    });
  }
  res.json(reply);
});

router.post('/reset', async (req, res) => {
  const password = String(req.body?.password || '');
  if (password.length < 8) throw badRequest('Password must be at least 8 characters');
  const passwordHash = await bcrypt.hash(password, 10);
  await withAdmin(async (client) => {
    const userId = await consumeToken(client, 'reset', req.body?.token);
    if (!userId) throw new HttpError(400, 'This reset link is invalid or has expired. Please ask for a new one.');
    // Opening the emailed link also proves the person owns the address.
    const user = (await client.query(
      `UPDATE users SET password_hash = $1, password_changed_at = now(), email_verified_at = coalesce(email_verified_at, now())
        WHERE id = $2 RETURNING full_name`, [passwordHash, userId])).rows[0];
    await auditForUser(client, userId, user.full_name, 'auth.password_reset');
    await client.query(
      "UPDATE sessions SET revoked_at = now(), revoked_reason = 'password reset' WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
  });
  res.json({ ok: true });
});

// US-201: accepting an invitation proves the address and sets the first password.
router.post('/invite', async (req, res) => {
  const password = String(req.body?.password || '');
  if (password.length < 8) throw badRequest('Password must be at least 8 characters');
  const passwordHash = await bcrypt.hash(password, 10);
  const email = await withAdmin(async (client) => {
    const userId = await consumeToken(client, 'invite', req.body?.token);
    if (!userId) throw new HttpError(400, 'This invitation is invalid or has expired. Ask your manager to send it again.');
    const user = (await client.query(
      `UPDATE users SET password_hash = $1, password_changed_at = now(), email_verified_at = coalesce(email_verified_at, now())
        WHERE id = $2 RETURNING full_name, email`, [passwordHash, userId])).rows[0];
    await auditForUser(client, userId, user.full_name, 'auth.invite_accepted');
    return user.email;
  });
  res.json({ ok: true, email });
});

// ---------------------------------------------------------------- email verification (US-101)

async function sendVerification(client, user) {
  const token = await issueToken(client, 'verify', user.id, config.emailVerifyMinutes);
  await sendMail({
    to: user.email,
    subject: 'Confirm your email for TillCloud',
    text: `Hi ${user.full_name},\n\nWelcome to TillCloud. Please confirm your email address by opening this link `
      + `within ${config.emailVerifyMinutes / 60} hours:\n\n${config.appUrl}/#/verify/${token}\n\n`
      + 'If you did not sign up, ignore this email.',
  });
}

router.post('/verify', async (req, res) => {
  const out = await withAdmin(async (client) => {
    const userId = await consumeToken(client, 'verify', req.body?.token);
    if (!userId) throw new HttpError(400, 'This confirmation link is invalid or has expired. Sign in to get a new one.');
    const user = (await client.query(
      'UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1 RETURNING full_name',
      [userId])).rows[0];
    await auditForUser(client, userId, user.full_name, 'auth.email_verified');
    // Sign straight in to the business they most recently created or joined.
    // Never a shortcut past two-factor sign-in.
    if ((await client.query('SELECT totp_enabled_at FROM users WHERE id = $1', [userId])).rows[0].totp_enabled_at) return null;
    return (await client.query(
      `SELECT m.id AS member_id, m.tenant_id, m.user_id FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.active AND t.status = 'active' ORDER BY m.created_at DESC LIMIT 1`, [userId])).rows[0];
  });
  res.json(out ? { ok: true, token: await tenantSession(req, out, 'email_link') } : { ok: true });
});

router.post('/verify/resend', async (req, res) => {
  const email = emailFrom(req);
  if (throttled(`ip:${req.ip}`, 20)) throw new HttpError(429, 'Too many requests. Please try again in a few minutes.');
  const reply = { ok: true, message: 'If that email is waiting for confirmation, we have sent a new link.' };
  if (throttled(`verify:${email}`, 3)) return res.json(reply);
  const user = (await adminPool.query(
    'SELECT id, full_name, email FROM users WHERE email = $1 AND email_verified_at IS NULL', [email])).rows[0];
  if (user) await withAdmin((client) => sendVerification(client, user));
  res.json(reply);
});

function emailFrom(req) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('Enter a valid email address');
  return email;
}

/** Records an account event in the audit log of every business the person belongs to. */
function auditForUser(client, userId, name, action) {
  return client.query(
    `INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id)
     SELECT m.tenant_id, m.id, $2, $3, 'user', $4 FROM memberships m WHERE m.user_id = $1`,
    [userId, name, action, String(userId)]);
}

const unverified = () => new HttpError(403, 'Please confirm your email address first. Check your inbox for the link we sent.',
  { verify_required: true });

// Platform admin who also belongs to tenants can explicitly enter the console.
router.post('/platform', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const user = (await adminPool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
  if (!user || !user.is_platform_admin || !(await bcrypt.compare(String(req.body?.password || ''), user.password_hash))) {
    throw new HttpError(401, 'Email or password is incorrect');
  }
  if (!user.email_verified_at) throw unverified();
  res.json(await finishSignIn(req, user, null));
});

// ---------------------------------------------------------------- two-factor sign-in (US-206)

// Second step of a sign-in for people with two-factor sign-in: a code from
// their authenticator app, or one of their recovery codes.
router.post('/mfa/verify', async (req, res) => {
  let claims;
  try {
    claims = jwt.verify(String(req.body?.mfa_token || ''), config.jwtSecret);
  } catch {
    throw new HttpError(401, 'That took too long. Please sign in again.', { restart: true });
  }
  if (claims.scope !== 'mfa') throw new HttpError(401, 'Please sign in again', { restart: true });
  if (throttled(`mfa:${claims.uid}`, 5, 5 * 60 * 1000)) {
    throw new HttpError(429, 'Too many attempts. Wait 5 minutes and sign in again.');
  }
  const user = (await adminPool.query('SELECT * FROM users WHERE id = $1', [claims.uid])).rows[0];
  if (!user?.totp_enabled_at) throw new HttpError(401, 'Please sign in again', { restart: true });

  const code = String(req.body?.code || '').trim();
  let ok = false;
  if (/^\d{6}$/.test(code.replace(/\s/g, ''))) {
    const step = verifyTotp(decryptSecret(user.totp_secret_enc), code, Number(user.totp_last_step));
    // Recording the step atomically means the same code cannot be used twice.
    ok = step !== null && (await adminPool.query(
      'UPDATE users SET totp_last_step = $2 WHERE id = $1 AND totp_last_step < $2', [user.id, step])).rowCount === 1;
  } else if (code) {
    ok = (await adminPool.query(
      `UPDATE mfa_recovery_codes SET used_at = now() WHERE id = (
         SELECT id FROM mfa_recovery_codes WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL LIMIT 1) RETURNING id`,
      [user.id, hashRecoveryCode(code)])).rowCount === 1;
    if (ok) await withAdmin((c) => auditForUser(c, user.id, user.full_name, 'auth.mfa_recovery_code_used'));
  }
  if (!ok) throw new HttpError(401, 'That code is not right. Check your authenticator app and try again.');

  if (!claims.tid) return res.json({ token: await createSession(req, { userId: user.id, scope: 'platform', method: 'password', mfa: true }) });
  const m = (await adminPool.query(
    `SELECT m.id AS member_id, m.tenant_id, m.user_id, t.status FROM memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.id = $1 AND m.tenant_id = $2 AND m.active`, [claims.mid, claims.tid])).rows[0];
  if (!m) throw new HttpError(401, 'You are no longer a member of that business');
  if (m.status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
  res.json({ token: await tenantSession(req, m, 'password', true) });
});

// ---------------------------------------------------------------- PIN switch and unlock (US-204, US-207)

// Switches the person using a shared till, or unlocks a till that locked
// itself after inactivity. Either way a new session starts for whoever's PIN
// it is and the device's previous session ends.
router.post('/pin', authenticateAllowLocked, requireTenant, async (req, res) => {
  const pin = String(req.body?.pin || '');
  if (!/^\d{4,6}$/.test(pin)) throw badRequest('PIN must be 4 to 6 digits');
  const tenantId = req.auth.tenantId;
  const lockedUntil = pinLockedUntil(tenantId);
  if (lockedUntil) {
    throw new HttpError(429, `Too many wrong PINs. Try again in ${Math.ceil((lockedUntil - Date.now()) / 60000)} minute(s).`);
  }
  const match = await withTenant(tenantId, async (client) => {
    const { rows } = await client.query(
      'SELECT id AS member_id, tenant_id, user_id, pin_hash FROM memberships WHERE active AND pin_hash IS NOT NULL',
    );
    for (const row of rows) {
      if (await bcrypt.compare(pin, row.pin_hash)) {
        const name = (await client.query('SELECT full_name FROM users WHERE id = $1', [row.user_id])).rows[0]?.full_name;
        await audit(client, { auth: { memberId: row.member_id, name } }, req.auth.locked ? 'auth.unlocked' : 'auth.pin_login',
          'membership', row.member_id);
        return row;
      }
    }
    return null;
  });
  if (!match) {
    recordPinFailure(tenantId);
    throw new HttpError(401, 'PIN not recognised');
  }
  clearPinFailures(tenantId);
  await revokeSessions('id = $1', [req.auth.sessionId], req.auth.locked ? 'unlocked by PIN' : 'switched user');
  res.json({ token: await tenantSession(req, match, 'pin') });
});

router.use(authenticate);

router.post('/logout', async (req, res) => {
  if (req.auth.impersonationId) await endImpersonation(req.auth.impersonationId, 'signed out', req.auth.name);
  await revokeSessions('id = $1', [req.auth.sessionId], 'signed out');
  res.status(204).end();
});

// US-1302: the support agent ends their session as someone else.
router.post('/impersonation/end', async (req, res) => {
  if (!req.auth.impersonationId) throw new HttpError(400, 'This is not a support session');
  await endImpersonation(req.auth.impersonationId, 'ended by support', req.auth.name);
  res.status(204).end();
});

// ---------------------------------------------------------------- my sessions (US-207)

router.get('/sessions', async (req, res) => {
  const { rows } = await adminPool.query(
    `SELECT s.id, s.scope, s.method, s.mfa, s.user_agent, s.ip, s.created_at, s.last_seen_at, t.name AS tenant_name
       FROM sessions s LEFT JOIN tenants t ON t.id = s.tenant_id
      WHERE s.user_id = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
      ORDER BY s.last_seen_at DESC`, [req.auth.userId]);
  res.json(rows.map((r) => ({ ...r, current: r.id === req.auth.sessionId })));
});

router.post('/sessions/:id/revoke', async (req, res) => {
  const r = await revokeSessions('id = $1 AND user_id = $2', [String(req.params.id), req.auth.userId], 'signed out remotely');
  if (!r.rowCount) throw new HttpError(404, 'Session not found');
  res.status(204).end();
});

router.post('/sessions/revoke-others', async (req, res) => {
  const r = await revokeSessions('user_id = $1 AND id <> $2', [req.auth.userId, req.auth.sessionId], 'signed out everywhere');
  res.json({ revoked: r.rowCount });
});

// ---------------------------------------------------------------- set up two-factor sign-in (US-206)

router.post('/mfa/setup', async (req, res) => {
  const user = (await adminPool.query('SELECT email, totp_enabled_at FROM users WHERE id = $1', [req.auth.userId])).rows[0];
  if (user.totp_enabled_at) throw new HttpError(409, 'Two-factor sign-in is already on');
  const secret = newSecret();
  await adminPool.query('UPDATE users SET totp_pending_enc = $2 WHERE id = $1', [req.auth.userId, encryptSecret(secret)]);
  const uri = otpauthUri(user.email, secret);
  res.json({ secret: base32(secret).match(/.{1,4}/g).join(' '), uri, qr_svg: qrSvg(uri) });
});

router.post('/mfa/enable', async (req, res) => {
  const codes = newRecoveryCodes();
  await withAdmin(async (client) => {
    const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.auth.userId])).rows[0];
    if (user.totp_enabled_at) throw new HttpError(409, 'Two-factor sign-in is already on');
    if (!user.totp_pending_enc) throw badRequest('Start the set-up again');
    const step = verifyTotp(decryptSecret(user.totp_pending_enc), req.body?.code, 0);
    if (step === null) throw badRequest('That code is not right. Check the time on your phone and try the newest code.');
    await client.query(
      `UPDATE users SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL, totp_enabled_at = now(),
              totp_last_step = $2 WHERE id = $1`, [user.id, step]);
    await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [user.id]);
    for (const c of codes) {
      await client.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [user.id, hashRecoveryCode(c)]);
    }
    await client.query('UPDATE sessions SET mfa = true WHERE id = $1', [req.auth.sessionId]);
    await auditForUser(client, user.id, user.full_name, 'auth.mfa_enabled');
  });
  res.json({ recovery_codes: codes });
});

/** Re-checks the password and a current code before changing two-factor settings. */
async function confirmIdentity(client, userId, body) {
  const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId])).rows[0];
  if (!user.totp_enabled_at) throw new HttpError(409, 'Two-factor sign-in is not on');
  if (!(await bcrypt.compare(String(body?.password || ''), user.password_hash))) throw new HttpError(401, 'Password is incorrect');
  const step = verifyTotp(decryptSecret(user.totp_secret_enc), body?.code, Number(user.totp_last_step));
  if (step === null) throw new HttpError(401, 'That code is not right');
  await client.query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [userId, step]);
  return user;
}

router.post('/mfa/disable', async (req, res) => {
  await withAdmin(async (client) => {
    const enforced = (await client.query(
      `SELECT t.name FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.active AND t.require_mfa
          AND (m.role = ANY($2::text[]) OR EXISTS (SELECT 1 FROM roles r WHERE r.id = m.role_id AND r.permissions && $3::text[]))
        LIMIT 1`, [req.auth.userId, SENSITIVE_BUILTIN_ROLES, SENSITIVE_PERMISSIONS])).rows[0];
    if (enforced) throw new HttpError(409, `${enforced.name} requires two-factor sign-in for your role, so it cannot be turned off.`);
    const user = await confirmIdentity(client, req.auth.userId, req.body);
    await client.query(
      'UPDATE users SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL WHERE id = $1', [user.id]);
    await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [user.id]);
    await auditForUser(client, user.id, user.full_name, 'auth.mfa_disabled');
  });
  res.status(204).end();
});

router.post('/mfa/recovery-codes', async (req, res) => {
  const codes = newRecoveryCodes();
  await withAdmin(async (client) => {
    const user = await confirmIdentity(client, req.auth.userId, req.body);
    await client.query('DELETE FROM mfa_recovery_codes WHERE user_id = $1', [user.id]);
    for (const c of codes) {
      await client.query('INSERT INTO mfa_recovery_codes (user_id, code_hash) VALUES ($1, $2)', [user.id, hashRecoveryCode(c)]);
    }
    await auditForUser(client, user.id, user.full_name, 'auth.mfa_recovery_codes_replaced');
  });
  res.json({ recovery_codes: codes });
});

router.get('/me', async (req, res) => {
  if (req.auth.scope === 'platform') {
    const u = (await adminPool.query('SELECT totp_enabled_at FROM users WHERE id = $1', [req.auth.userId])).rows[0];
    return res.json({ scope: 'platform', user: { id: req.auth.userId, name: req.auth.name, mfa_enabled: Boolean(u.totp_enabled_at) },
      is_platform_admin: true });
  }
  const data = await tx(req, async (client) => {
    const tenant = (await client.query(
      `SELECT t.id, t.slug, t.name, t.business_type, t.currency, t.timezone, t.locale, t.logo, t.cash_variance_threshold_cents, t.address, t.phone, t.receipt_header,
              t.receipt_footer, t.allow_negative_stock, t.require_mfa, t.idle_lock_minutes, t.loyalty_enabled, t.loyalty_points_per_unit,
              t.loyalty_point_value_cents, t.loyalty_min_redeem_points, t.loyalty_max_redeem_pct, t.offline_card_limit_cents, t.status, t.plan_code, t.subscription_status, t.trial_ends_at, p.name AS plan_name,
              t.closed_at, t.deletion_due_at, t.region_code, rg.name AS region_name, rg.location AS region_location
         FROM tenants t JOIN plans p ON p.code = t.plan_code JOIN regions rg ON rg.code = t.region_code`,
    )).rows[0];
    // has_tables (US-409): the store uses table service, so the till shows Tables and Kitchen.
    const stores = (await client.query(
      `SELECT s.id, s.name, s.address, s.price_list_id, s.timezone,
              EXISTS (SELECT 1 FROM dining_tables d WHERE d.store_id = s.id AND d.active) AS has_tables
         FROM stores s WHERE s.active AND ($1::uuid[] IS NULL OR s.id = ANY ($1)) ORDER BY s.created_at`, [req.auth.storeIds])).rows;
    const registers = (await client.query(
      'SELECT id, store_id, name FROM registers WHERE active ORDER BY created_at',
    )).rows;
    const memberships = (await adminPool.query(
      `SELECT t.slug, t.name FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.active ORDER BY t.name`, [req.auth.userId])).rows;
    return { tenant, stores, registers, memberships };
  });
  res.json({
    scope: 'tenant',
    user: { id: req.auth.userId, member_id: req.auth.memberId, name: req.auth.name, role: req.auth.role,
      role_id: req.auth.roleId, role_name: req.auth.roleName, discount_limit_pct: req.auth.discountLimitPct,
      mfa_enabled: req.auth.mfaEnabled, store_ids: req.auth.storeIds },
    mfa_setup_required: req.auth.mfaSetupRequired,
    permissions: req.auth.permissions,
    is_platform_admin: req.auth.isPlatformAdmin,
    subscription_ok: req.auth.subscriptionOk,
    // US-1304: which flagged features this business has.
    features: await featuresFor(req.auth.tenantId, data.tenant.plan_code),
    impersonation: req.auth.impersonation
      ? { by: req.auth.impersonation.admin_name, reason: req.auth.impersonation.reason, expires_at: req.auth.impersonation.expires_at }
      : null,
    ...data,
  });
});

export default router;
