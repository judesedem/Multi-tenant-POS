import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { adminPool, withAdmin, withTenant } from '../db.js';
import { authenticate, signToken, pinLockedUntil, recordPinFailure, clearPinFailures, requireTenant } from '../auth.js';
import { HttpError, badRequest, audit } from '../http.js';
import { provisionTenant } from '../provision.js';
import { permissionsFor } from '../permissions.js';

const router = Router();
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function tenantToken(m) {
  return signToken({ scope: 'tenant', uid: m.user_id, tid: m.tenant_id, mid: m.member_id });
}

// US-101 / US-102: self-serve sign-up with setup details in one request.
router.post('/signup', async (req, res) => {
  const result = await withAdmin((client) => provisionTenant(client, req.body || {}));
  res.status(201).json({
    token: signToken({ scope: 'tenant', uid: result.userId, tid: result.tenant.id, mid: result.memberId }),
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

  const { rows } = await adminPool.query(
    `SELECT m.id AS member_id, m.tenant_id, m.user_id, m.role, t.slug, t.name, t.status
       FROM memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1 AND m.active ORDER BY t.name`,
    [user.id],
  );

  if (slug) {
    const m = rows.find((r) => r.slug === slug);
    if (!m) throw new HttpError(401, 'You are not a member of that business');
    if (m.status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
    return res.json({ token: tenantToken(m) });
  }
  if (rows.length === 1 && !user.is_platform_admin) {
    if (rows[0].status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
    return res.json({ token: tenantToken(rows[0]) });
  }
  if (rows.length === 0 && user.is_platform_admin) {
    return res.json({ token: signToken({ scope: 'platform', uid: user.id }) });
  }
  res.json({
    choose: rows.map((r) => ({ slug: r.slug, name: r.name, role: r.role, status: r.status })),
    platform_admin: user.is_platform_admin,
  });
});

// Platform admin who also belongs to tenants can explicitly enter the console.
router.post('/platform', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const user = (await adminPool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
  if (!user || !user.is_platform_admin || !(await bcrypt.compare(String(req.body?.password || ''), user.password_hash))) {
    throw new HttpError(401, 'Email or password is incorrect');
  }
  res.json({ token: signToken({ scope: 'platform', uid: user.id }) });
});

router.use(authenticate);

// US-204: switch the person using a shared till with a PIN.
router.post('/pin', requireTenant, async (req, res) => {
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
        await audit(client, { auth: { memberId: row.member_id, name } }, 'auth.pin_login', 'membership', row.member_id);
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
  res.json({ token: tenantToken(match) });
});

router.get('/me', async (req, res) => {
  if (req.auth.scope === 'platform') {
    return res.json({ scope: 'platform', user: { id: req.auth.userId, name: req.auth.name }, is_platform_admin: true });
  }
  const data = await withTenant(req.auth.tenantId, async (client) => {
    const tenant = (await client.query(
      `SELECT t.id, t.slug, t.name, t.business_type, t.currency, t.timezone, t.address, t.phone, t.receipt_header,
              t.receipt_footer, t.status, t.plan_code, t.subscription_status, t.trial_ends_at, p.name AS plan_name
         FROM tenants t JOIN plans p ON p.code = t.plan_code`,
    )).rows[0];
    const stores = (await client.query('SELECT id, name, address FROM stores WHERE active ORDER BY created_at')).rows;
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
    user: { id: req.auth.userId, member_id: req.auth.memberId, name: req.auth.name, role: req.auth.role },
    permissions: permissionsFor(req.auth.role),
    is_platform_admin: req.auth.isPlatformAdmin,
    subscription_ok: req.auth.subscriptionOk,
    ...data,
  });
});

export default router;
