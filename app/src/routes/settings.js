import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { adminPool, withAdmin } from '../db.js';
import { issueToken } from '../emailTokens.js';
import { sendMail } from '../mailer.js';
import { config } from '../config.js';
import { requirePermission, revokeSessions } from '../auth.js';
import { HttpError, audit, badRequest, conflict, notFound, str, tx, uuid, int, date } from '../http.js';
import { DISCOUNT_LIMIT_PCT, PERMISSIONS, ROLES, permissionsFor } from '../permissions.js';
import { backupTenant } from '../regions.js';
import { changePlan, payInvoice, previewChange, sendRecoveredMail, usage } from '../billing.js';

const router = Router();

async function planLimits(client) {
  return (await client.query(
    `SELECT p.* FROM plans p JOIN tenants t ON t.plan_code = p.code`,
  )).rows[0];
}

// US-1101: plan limits are enforced on the server.
async function enforceLimit(client, kind) {
  const plan = await planLimits(client);
  const sql = {
    stores: 'SELECT count(*)::int AS n FROM stores WHERE active',
    registers: 'SELECT count(*)::int AS n FROM registers WHERE active',
    users: 'SELECT count(*)::int AS n FROM memberships WHERE active',
  }[kind];
  const { n } = (await client.query(sql)).rows[0];
  const max = plan[`max_${kind}`];
  if (n >= max) {
    throw new HttpError(402, `Your ${plan.name} plan allows ${max} ${kind}. Upgrade your plan to add more.`);
  }
}

// ---------------------------------------------------------------- business profile (US-104)

function parseLocale(value) {
  const v = str(value, { field: 'Locale', max: 35 });
  if (!v) return '';
  try { return Intl.getCanonicalLocales(v)[0]; } catch { throw badRequest('Locale must look like en-GH or fr-FR'); }
}

// The picture itself is checked, not just what the browser says it is.
function parseLogo(value) {
  const v = String(value || '');
  if (!v) return '';
  const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  const bytes = m && Buffer.from(m[2], 'base64');
  const magic = m && (m[1] === 'png' ? '89504e47' : 'ffd8ff');
  if (!m || !bytes.toString('hex', 0, 4).startsWith(magic)) throw badRequest('The logo must be a PNG or JPEG picture');
  if (bytes.length > 100 * 1024) throw badRequest('The logo must be 100 KB or smaller');
  return v;
}

async function checkTimezone(client, timezone) {
  if (!(await client.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [timezone])).rowCount) {
    throw badRequest(`Unknown timezone ${timezone}`);
  }
}

router.put('/tenant', requirePermission('settings.manage'), async (req, res) => {
  const b = req.body || {};
  const fields = {
    name: str(b.name, { field: 'Business name', required: true }),
    address: str(b.address, { field: 'Address', max: 300 }),
    phone: str(b.phone, { field: 'Phone', max: 40 }),
    receipt_header: str(b.receipt_header, { field: 'Receipt header', max: 300 }),
    receipt_footer: str(b.receipt_footer, { field: 'Receipt footer', max: 300 }),
    timezone: str(b.timezone, { field: 'Timezone', required: true }),
    currency: str(b.currency, { field: 'Currency', required: true }).toUpperCase(),
    allow_negative_stock: Boolean(b.allow_negative_stock),
    // US-903: largest card sale accepted while offline (0: cards need a connection).
    offline_card_limit_cents: b.offline_card_limit == null || b.offline_card_limit === '' ? 0
      : Math.round(Number(b.offline_card_limit) * 100),
    // US-104: left alone when not sent, so older clients do not wipe them.
    locale: b.locale === undefined ? null : parseLocale(b.locale),
    logo: b.logo === undefined ? null : parseLogo(b.logo),
    cash_variance_threshold_cents: b.cash_variance_threshold == null || b.cash_variance_threshold === '' ? null
      : Math.round(Number(b.cash_variance_threshold) * 100),
  };
  const threshold = fields.cash_variance_threshold_cents;
  if (threshold !== null && !(threshold >= 0 && threshold <= 100_000_000)) throw badRequest('The cash difference limit must be a positive amount');
  if (!(fields.offline_card_limit_cents >= 0 && fields.offline_card_limit_cents <= 100_000_000)) {
    throw badRequest('The offline card limit must be a positive amount');
  }
  if (!/^[A-Z]{3}$/.test(fields.currency)) throw badRequest('Currency must be a 3-letter ISO code');
  const tenant = await tx(req, async (client) => {
    const current = (await client.query('SELECT currency FROM tenants')).rows[0];
    if (current.currency !== fields.currency) {
      const sold = (await client.query('SELECT 1 FROM sales LIMIT 1')).rowCount;
      if (sold) throw conflict('Currency cannot be changed after the first sale. Contact support for help.');
    }
    await checkTimezone(client, fields.timezone);
    const row = (await client.query(
      `UPDATE tenants SET name=$1, address=$2, phone=$3, receipt_header=$4, receipt_footer=$5, timezone=$6, currency=$7,
              allow_negative_stock=$8, offline_card_limit_cents=$9,
              locale=coalesce($10, locale), logo=coalesce($11, logo),
              cash_variance_threshold_cents=coalesce($12, cash_variance_threshold_cents)
       RETURNING id, name`, Object.values(fields))).rows[0];
    await audit(client, req, 'settings.updated', 'tenant', row.id, { ...fields, logo: fields.logo === null ? undefined : fields.logo ? 'changed' : 'removed' });
    return row;
  });
  res.json(tenant);
});

// ---------------------------------------------------------------- sign-in security (US-206, US-207)

router.put('/tenant/security', requirePermission('settings.manage'), async (req, res) => {
  const requireMfa = Boolean(req.body?.require_mfa);
  const idle = int(req.body?.idle_lock_minutes, { field: 'Lock after', min: 1, max: 720 });
  if (requireMfa && !req.auth.mfaEnabled) {
    throw conflict('Turn on two-factor sign-in for your own account first (Settings → My account).');
  }
  const out = await tx(req, async (c) => {
    const row = (await c.query(
      'UPDATE tenants SET require_mfa = $1, idle_lock_minutes = $2 RETURNING require_mfa, idle_lock_minutes', [requireMfa, idle])).rows[0];
    await audit(c, req, 'settings.security_updated', 'tenant', req.auth.tenantId, row);
    return row;
  });
  res.json(out);
});

// ---------------------------------------------------------------- loyalty rules (US-703)

router.put('/tenant/loyalty', requirePermission('settings.manage'), async (req, res) => {
  const b = req.body || {};
  const num = (v, field, min, max) => {
    const n = Number(v);
    if (v === '' || v == null || !Number.isFinite(n) || n < min || n > max) throw badRequest(`${field} must be between ${min} and ${max}`);
    return Math.round(n * 100) / 100;
  };
  const f = {
    loyalty_enabled: Boolean(b.loyalty_enabled),
    loyalty_points_per_unit: num(b.loyalty_points_per_unit, 'Points per unit spent', 0, 1000),
    loyalty_point_value_cents: num(b.loyalty_point_value_cents, 'Value of one point', 0.01, 100000),
    loyalty_min_redeem_points: int(b.loyalty_min_redeem_points, { field: 'Minimum points to redeem', min: 1, max: 10_000_000 }),
    loyalty_max_redeem_pct: int(b.loyalty_max_redeem_pct, { field: 'Largest share of a sale', min: 1, max: 100 }),
  };
  const out = await tx(req, async (c) => {
    const row = (await c.query(
      `UPDATE tenants SET loyalty_enabled = $1, loyalty_points_per_unit = $2, loyalty_point_value_cents = $3,
              loyalty_min_redeem_points = $4, loyalty_max_redeem_pct = $5
       RETURNING loyalty_enabled, loyalty_points_per_unit, loyalty_point_value_cents, loyalty_min_redeem_points, loyalty_max_redeem_pct`,
      Object.values(f))).rows[0];
    await audit(c, req, 'settings.loyalty_updated', 'tenant', req.auth.tenantId, f);
    return row;
  });
  res.json(out);
});

// ---------------------------------------------------------------- stores & registers (US-301)

router.get('/stores', async (req, res) => {
  res.json(await tx(req, async (client) => ({
    stores: (await client.query('SELECT * FROM stores ORDER BY created_at')).rows,
    registers: (await client.query('SELECT * FROM registers ORDER BY created_at')).rows,
    tax_rates: (await client.query('SELECT id, name, rate, inclusive FROM tax_rates ORDER BY name')).rows,
    tax_rules: (await client.query('SELECT store_id, tax_rate_id, applied_tax_rate_id FROM store_tax_rules')).rows,
  })));
});

// US-301: a store's own time zone (empty: the business's) and tax rules.
router.put('/stores/:id', requirePermission('settings.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const timezone = str(req.body?.timezone, { field: 'Timezone', max: 60 }) || null;
  const rules = req.body?.tax_rules;
  if (rules !== undefined && (!Array.isArray(rules) || rules.length > 50)) throw badRequest('tax_rules must be a list');
  const row = await tx(req, async (client) => {
    if (timezone) await checkTimezone(client, timezone);
    const r = (await client.query('UPDATE stores SET timezone = $1 WHERE id = $2 RETURNING *', [timezone, id])).rows[0];
    if (!r) throw notFound('Store not found');
    if (rules) {
      await client.query('DELETE FROM store_tax_rules WHERE store_id = $1', [id]);
      for (const rule of rules) {
        const from = uuid(rule?.tax_rate_id, 'tax_rate_id');
        const to = uuid(rule?.applied_tax_rate_id, 'applied_tax_rate_id');
        if (from === to) continue;
        // Both rates must be this business's own (row-level security hides others).
        const own = (await client.query('SELECT count(*)::int AS n FROM tax_rates WHERE id = ANY($1::uuid[])', [[from, to]])).rows[0].n;
        if (own !== 2) throw notFound('Tax rate not found');
        await client.query(
          `INSERT INTO store_tax_rules (tenant_id, store_id, tax_rate_id, applied_tax_rate_id) VALUES (current_tenant_id(), $1, $2, $3)
           ON CONFLICT (store_id, tax_rate_id) DO UPDATE SET applied_tax_rate_id = EXCLUDED.applied_tax_rate_id`, [id, from, to]);
      }
    }
    await audit(client, req, 'store.updated', 'store', id, { timezone, tax_rules: rules?.length });
    return r;
  });
  res.json(row);
});

router.post('/stores', requirePermission('settings.manage'), async (req, res) => {
  const name = str(req.body?.name, { field: 'Store name', required: true });
  const address = str(req.body?.address, { field: 'Address', max: 300 });
  const store = await tx(req, async (client) => {
    await enforceLimit(client, 'stores');
    const row = (await client.query(
      'INSERT INTO stores (tenant_id, name, address) VALUES (current_tenant_id(), $1, $2) RETURNING *', [name, address])).rows[0];
    await audit(client, req, 'store.created', 'store', row.id, { name });
    return row;
  });
  res.status(201).json(store);
});

// US-306: the price list a store sells from (null for normal prices).
router.put('/stores/:id/price-list', requirePermission('settings.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const listId = req.body?.price_list_id ? uuid(req.body.price_list_id, 'price_list_id') : null;
  const row = await tx(req, async (client) => {
    if (listId && !(await client.query('SELECT 1 FROM price_lists WHERE id = $1', [listId])).rowCount) {
      throw badRequest('That price list does not exist');
    }
    const r = (await client.query('UPDATE stores SET price_list_id = $1 WHERE id = $2 RETURNING *', [listId, id])).rows[0];
    if (!r) throw notFound('Store not found');
    await audit(client, req, 'store.price_list_changed', 'store', id, { price_list_id: listId });
    return r;
  });
  res.json(row);
});

router.post('/registers', requirePermission('settings.manage'), async (req, res) => {
  const name = str(req.body?.name, { field: 'Register name', required: true });
  const storeId = uuid(req.body?.store_id, 'store_id');
  const reg = await tx(req, async (client) => {
    await enforceLimit(client, 'registers');
    if (!(await client.query('SELECT 1 FROM stores WHERE id = $1', [storeId])).rowCount) throw notFound('Store not found');
    const row = (await client.query(
      'INSERT INTO registers (tenant_id, store_id, name) VALUES (current_tenant_id(), $1, $2) RETURNING *',
      [storeId, name])).rows[0];
    await audit(client, req, 'register.created', 'register', row.id, { name });
    return row;
  });
  res.status(201).json(reg);
});

// ---------------------------------------------------------------- taxes (US-307)

router.get('/tax-rates', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query('SELECT * FROM tax_rates ORDER BY is_default DESC, name')).rows));
});

router.post('/tax-rates', requirePermission('products.manage'), async (req, res) => {
  const name = str(req.body?.name, { field: 'Tax name', required: true });
  const pct = Number(req.body?.rate_pct);
  if (!(pct >= 0 && pct < 100)) throw badRequest('Rate must be between 0 and 100 percent');
  const row = await tx(req, async (client) => {
    if (req.body?.is_default) await client.query('UPDATE tax_rates SET is_default = false');
    const r = (await client.query(
      `INSERT INTO tax_rates (tenant_id, name, rate, inclusive, is_default)
       VALUES (current_tenant_id(), $1, $2, $3, $4) RETURNING *`,
      [name, pct / 100, Boolean(req.body?.inclusive), Boolean(req.body?.is_default)])).rows[0];
    await audit(client, req, 'tax_rate.created', 'tax_rate', r.id, { name, rate: pct, inclusive: r.inclusive });
    return r;
  });
  res.status(201).json(row);
});

// ---------------------------------------------------------------- categories

router.get('/categories', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query('SELECT * FROM categories ORDER BY sort_order, name')).rows));
});

router.post('/categories', requirePermission('products.manage'), async (req, res) => {
  const name = str(req.body?.name, { field: 'Category name', required: true, max: 60 });
  const color = /^#[0-9a-f]{6}$/i.test(req.body?.color || '') ? req.body.color : '#0b6e4f';
  const row = await tx(req, async (client) => {
    const r = (await client.query(
      `INSERT INTO categories (tenant_id, name, color, sort_order)
       VALUES (current_tenant_id(), $1, $2, (SELECT coalesce(max(sort_order), 0) + 1 FROM categories))
       ON CONFLICT (tenant_id, name) DO NOTHING RETURNING *`, [name, color])).rows[0];
    if (!r) throw conflict('A category with that name already exists');
    await audit(client, req, 'category.created', 'category', r.id, { name });
    return r;
  });
  res.status(201).json(row);
});

// ---------------------------------------------------------------- staff (US-201, US-202, US-204)

// US-1401: which stores a staff member may see. null = all. Someone limited
// to some stores can only give access within those stores.
async function storeAccess(client, req, value, role) {
  if (value === undefined) return undefined;
  if (value === null || (Array.isArray(value) && !value.length)) {
    if (req.auth.storeIds) throw new HttpError(403, 'You can only give access to your own stores');
    return null;
  }
  if (!Array.isArray(value)) throw badRequest('store_ids must be a list of stores, or null for all stores');
  if (role === 'owner') throw badRequest('Owners always see every store');
  const ids = [...new Set(value.map((v) => uuid(v, 'store_id')))];
  const found = (await client.query('SELECT count(*)::int AS n FROM stores WHERE id = ANY ($1::uuid[])', [ids])).rows[0].n;
  if (found !== ids.length) throw notFound('Store not found');
  if (req.auth.storeIds && ids.some((i) => !req.auth.storeIds.includes(i))) throw new HttpError(403, 'You can only give access to your own stores');
  return ids;
}

router.get('/staff', requirePermission('staff.manage'), async (req, res) => {
  const rows = await tx(req, async (c) => (await c.query(
    `SELECT m.id, m.role, m.role_id, coalesce(r.name, m.role) AS role_name, m.active, (m.pin_hash IS NOT NULL) AS has_pin,
            m.store_ids, m.created_at, u.full_name, u.email, (u.totp_enabled_at IS NOT NULL) AS mfa_enabled,
            (u.email_verified_at IS NULL) AS invite_pending
       FROM memberships m JOIN users u ON u.id = m.user_id LEFT JOIN roles r ON r.id = m.role_id
      ORDER BY m.active DESC, u.full_name`)).rows);
  // Sessions are kept away from the app role, so they are counted here.
  const counts = new Map((await adminPool.query(
    `SELECT member_id, count(*)::int AS n FROM sessions
      WHERE tenant_id = $1 AND revoked_at IS NULL AND expires_at > now() GROUP BY member_id`,
    [req.auth.tenantId])).rows.map((r) => [r.member_id, r.n]));
  res.json(rows.map((r) => ({ ...r, active_sessions: counts.get(r.id) || 0 })));
});

// US-207: sign a staff member out on every device (lost phone, left the business...).
router.post('/staff/:id/revoke-sessions', requirePermission('staff.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const member = await tx(req, async (c) => {
    const m = (await c.query('SELECT id, role, role_id FROM memberships WHERE id = $1', [id])).rows[0];
    if (!m) throw notFound('Staff member not found');
    if (m.role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can sign out another owner');
    checkWithinOwnPermissions(req, await currentPermissions(c, m), 'sign out someone who has');
    return m;
  });
  const r = await revokeSessions('member_id = $1 AND tenant_id = $2', [member.id, req.auth.tenantId], 'revoked by staff manager');
  await tx(req, (c) => audit(c, req, 'staff.sessions_revoked', 'membership', id, { sessions: r.rowCount }));
  res.json({ revoked: r.rowCount });
});

async function pinInUse(client, pin, exceptMemberId) {
  const { rows } = await client.query('SELECT id, pin_hash FROM memberships WHERE pin_hash IS NOT NULL AND active');
  for (const r of rows) {
    if (r.id !== exceptMemberId && await bcrypt.compare(pin, r.pin_hash)) return true;
  }
  return false;
}

/**
 * Works out the role being assigned: a built-in name in `role`, or a custom
 * role's id in `role_id`. Nobody but an owner can hand out permissions they do
 * not have themselves, so a manager cannot create a more powerful account.
 */
async function resolveRole(client, req, body, fallback = 'cashier') {
  let target;
  if (body?.role_id) {
    const r = (await client.query('SELECT id, name, permissions FROM roles WHERE id = $1', [uuid(body.role_id, 'role_id')])).rows[0];
    if (!r) throw badRequest('Unknown role');
    target = { role: 'custom', role_id: r.id, name: r.name, permissions: r.permissions };
  } else {
    const role = String(body?.role || fallback);
    if (!ROLES[role]) throw badRequest('Unknown role');
    target = { role, role_id: null, name: role, permissions: permissionsFor(role) };
  }
  if (target.role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can grant the owner role');
  checkWithinOwnPermissions(req, target.permissions, 'give someone');
  return target;
}

function checkWithinOwnPermissions(req, permissions, verb) {
  if (req.auth.role === 'owner') return;
  const extra = permissions.filter((p) => !req.auth.permissions.includes(p));
  if (extra.length) {
    throw new HttpError(403, `You cannot ${verb} permissions you do not have yourself: ${extra.map((p) => PERMISSIONS[p] || p).join('; ')}`);
  }
}

async function currentPermissions(client, m) {
  if (m.role !== 'custom') return permissionsFor(m.role);
  return (await client.query('SELECT permissions FROM roles WHERE id = $1', [m.role_id])).rows[0]?.permissions || [];
}

/**
 * Adds a staff member. With no email service in the MVP, the response returns
 * a one-time temporary password for the owner to hand over (stands in for the
 * emailed invitation in US-201).
 */
router.post('/staff', requirePermission('staff.manage'), async (req, res) => {
  const email = str(req.body?.email, { field: 'Email', required: true }).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw badRequest('A valid email is required');
  const fullName = str(req.body?.full_name, { field: 'Name', required: true });
  const pin = req.body?.pin ? String(req.body.pin) : null;
  if (pin && !/^\d{4,6}$/.test(pin)) throw badRequest('PIN must be 4 to 6 digits');

  // Check the role before creating a login for someone.
  await tx(req, (client) => resolveRole(client, req, req.body));

  // Users are global, so the user row is written with the privileged pool; the
  // membership is then written under the tenant's RLS context. A new person has
  // no password anyone knows until they accept the invitation.
  const userId = await withAdmin(async (client) => {
    const existing = (await client.query('SELECT id FROM users WHERE email = $1', [email])).rows[0];
    if (existing) return existing.id;
    return (await client.query('INSERT INTO users (email, password_hash, full_name, email_verified_at) VALUES ($1, $2, $3, NULL) RETURNING id',
      [email, await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10), fullName])).rows[0].id;
  });

  const member = await tx(req, async (client) => {
    const target = await resolveRole(client, req, req.body);
    await enforceLimit(client, 'users');
    if (pin && await pinInUse(client, pin)) throw conflict('That PIN is already used by someone else');
    // A manager limited to some stores adds staff to those stores by default.
    let stores = await storeAccess(client, req, req.body?.store_ids, target.role);
    if (stores === undefined) stores = req.auth.storeIds;
    const row = (await client.query(
      `INSERT INTO memberships (tenant_id, user_id, role, role_id, pin_hash, store_ids) VALUES (current_tenant_id(), $1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, user_id) DO NOTHING RETURNING id, role, role_id, store_ids`,
      [userId, target.role, target.role_id, pin ? await bcrypt.hash(pin, 10) : null, target.role === 'owner' ? null : stores])).rows[0];
    if (!row) throw conflict('That person is already on your staff');
    await audit(client, req, 'staff.added', 'membership', row.id, { email, role: target.name });
    return row;
  });
  const invited = await sendInvite(req, userId);
  res.status(201).json({ ...member, email, invited });
});

// US-201: the invitation, or a note to someone who already has a password.
const INVITE_DAYS = 7;
async function sendInvite(req, userId) {
  const { user, business, token } = await withAdmin(async (client) => {
    const u = (await client.query('SELECT email, full_name, email_verified_at FROM users WHERE id = $1', [userId])).rows[0];
    const b = (await client.query('SELECT name FROM tenants WHERE id = $1', [req.auth.tenantId])).rows[0].name;
    return { user: u, business: b, token: u.email_verified_at ? null : await issueToken(client, 'invite', userId, INVITE_DAYS * 24 * 60) };
  });
  try {
    await sendMail(token ? {
      to: user.email,
      subject: `You are invited to ${business} on TillCloud`,
      text: `Hi ${user.full_name},\n\n${req.auth.name} added you to ${business}. Open this link within ${INVITE_DAYS} days to choose your password:\n\n`
        + `${config.appUrl}/#/invite/${token}\n\nIf you were not expecting this, ignore it.`,
    } : {
      to: user.email,
      subject: `You now have access to ${business} on TillCloud`,
      text: `Hi ${user.full_name},\n\n${req.auth.name} added you to ${business}. Sign in with your usual password at ${config.appUrl}.`,
    });
  } catch (err) {
    // The person is on the staff list; the invitation can be sent again.
    console.error('[invite] could not send', err.message);
    return null;
  }
  return Boolean(token);
}

router.post('/staff/:id/invite', requirePermission('staff.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const member = await tx(req, async (c) => {
    const m = (await c.query(
      `SELECT m.id, m.user_id, m.role, m.role_id, u.email_verified_at FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.id = $1 AND m.active`, [id])).rows[0];
    if (!m) throw notFound('Staff member not found');
    checkWithinOwnPermissions(req, await currentPermissions(c, m), 'invite someone who has');
    if (m.email_verified_at) throw conflict('They have already accepted');
    await audit(c, req, 'staff.invite_resent', 'membership', id);
    return m;
  });
  if (await sendInvite(req, member.user_id) === null) throw new HttpError(502, 'The email could not be sent. Try again.');
  res.json({ ok: true });
});

router.put('/staff/:id', requirePermission('staff.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const changes = {};
  const out = await tx(req, async (client) => {
    const current = (await client.query('SELECT * FROM memberships WHERE id = $1', [id])).rows[0];
    if (!current) throw notFound('Staff member not found');
    if (current.role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can change another owner');
    checkWithinOwnPermissions(req, await currentPermissions(client, current), 'change someone who has');
    let { role, role_id: roleId, active, pin_hash: pinHash } = current;
    const wantsChange = (req.body?.role_id && req.body.role_id !== roleId)
      || (!req.body?.role_id && req.body?.role !== undefined && req.body.role !== role);
    if (wantsChange) {
      const target = await resolveRole(client, req, req.body);
      role = target.role;
      roleId = target.role_id;
      changes.role = target.name;
    }
    if (req.body?.active !== undefined) {
      active = Boolean(req.body.active);
      changes.active = active;
    }
    if (req.body?.pin) {
      const pin = String(req.body.pin);
      if (!/^\d{4,6}$/.test(pin)) throw badRequest('PIN must be 4 to 6 digits');
      if (await pinInUse(client, pin, id)) throw conflict('That PIN is already used by someone else');
      pinHash = await bcrypt.hash(pin, 10);
      changes.pin = 'changed';
    }
    let storeIds = current.store_ids;
    // Someone limited to some stores cannot manage staff who work elsewhere.
    if (req.auth.storeIds && (!current.store_ids || current.store_ids.some((x) => !req.auth.storeIds.includes(x)))) {
      throw new HttpError(403, 'This person works at stores you do not manage');
    }
    const access = await storeAccess(client, req, req.body?.store_ids, role);
    if (access !== undefined) { storeIds = access; changes.store_ids = access || 'all'; }
    if (role === 'owner') storeIds = null;
    if (current.role === 'owner' && (role !== 'owner' || !active)) {
      const owners = (await client.query("SELECT count(*)::int AS n FROM memberships WHERE role = 'owner' AND active")).rows[0].n;
      if (owners <= 1) throw conflict('A business must keep at least one active owner');
    }
    await client.query('UPDATE memberships SET role=$1, role_id=$2, active=$3, pin_hash=$4, store_ids=$6 WHERE id=$5',
      [role, roleId, active, pinHash, id, storeIds]);
    await audit(client, req, 'staff.updated', 'membership', id, changes);
    return { id, role, role_id: roleId, active, store_ids: storeIds };
  });
  res.json(out);
});

// ---------------------------------------------------------------- custom roles (US-203)

const ownerOnly = (req) => {
  if (req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can create or change roles');
};

function roleFields(b) {
  const name = str(b?.name, { field: 'Role name', required: true, max: 40 });
  if (ROLES[name.toLowerCase()] || name.toLowerCase() === 'custom') throw badRequest(`"${name}" is a built-in role name. Choose another name.`);
  if (!Array.isArray(b?.permissions) || !b.permissions.length) throw badRequest('Choose at least one permission');
  const unknown = b.permissions.filter((p) => !PERMISSIONS[p]);
  if (unknown.length) throw badRequest(`Unknown permission: ${unknown.join(', ')}`);
  return {
    name,
    description: str(b.description, { field: 'Description', max: 200 }),
    permissions: [...new Set(b.permissions)].sort(),
    discount_limit_pct: int(b.discount_limit_pct ?? 0, { field: 'Discount limit', min: 0, max: 100 }),
  };
}

const duplicateRole = (err) => {
  if (err.code === '23505') throw conflict('A role with that name already exists');
  throw err;
};

router.get('/roles', requirePermission('staff.manage'), async (req, res) => {
  const custom = await tx(req, async (c) => (await c.query(
    `SELECT r.*, (SELECT count(*)::int FROM memberships m WHERE m.role_id = r.id AND m.active) AS members
       FROM roles r ORDER BY lower(r.name)`)).rows);
  res.json({
    permissions: PERMISSIONS,
    builtin: Object.entries(ROLES).map(([name, permissions]) => ({ name, permissions, discount_limit_pct: DISCOUNT_LIMIT_PCT[name] ?? 0 })),
    custom,
  });
});

router.post('/roles', requirePermission('staff.manage'), async (req, res) => {
  ownerOnly(req);
  const f = roleFields(req.body);
  const row = await tx(req, async (c) => {
    const r = (await c.query(
      `INSERT INTO roles (tenant_id, name, description, permissions, discount_limit_pct)
       VALUES (current_tenant_id(), $1, $2, $3, $4) RETURNING *`, Object.values(f)).catch(duplicateRole)).rows[0];
    await audit(c, req, 'role.created', 'role', r.id, f);
    return r;
  });
  res.status(201).json(row);
});

router.put('/roles/:id', requirePermission('staff.manage'), async (req, res) => {
  ownerOnly(req);
  const id = uuid(req.params.id);
  const f = roleFields(req.body);
  const row = await tx(req, async (c) => {
    const before = (await c.query('SELECT * FROM roles WHERE id = $1', [id])).rows[0];
    if (!before) throw notFound('Role not found');
    const r = (await c.query(
      `UPDATE roles SET name = $1, description = $2, permissions = $3, discount_limit_pct = $4, updated_at = now()
        WHERE id = $5 RETURNING *`, [...Object.values(f), id]).catch(duplicateRole)).rows[0];
    await audit(c, req, 'role.updated', 'role', id, {
      name: before.name !== f.name ? { from: before.name, to: f.name } : undefined,
      added: f.permissions.filter((p) => !before.permissions.includes(p)),
      removed: before.permissions.filter((p) => !f.permissions.includes(p)),
      discount_limit_pct: before.discount_limit_pct !== f.discount_limit_pct
        ? { from: before.discount_limit_pct, to: f.discount_limit_pct } : undefined,
    });
    return r;
  });
  res.json(row);
});

router.delete('/roles/:id', requirePermission('staff.manage'), async (req, res) => {
  ownerOnly(req);
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const r = (await c.query('SELECT name FROM roles WHERE id = $1', [id])).rows[0];
    if (!r) throw notFound('Role not found');
    const n = (await c.query('SELECT count(*)::int AS n FROM memberships WHERE role_id = $1', [id])).rows[0].n;
    if (n) throw conflict(`${n} staff member${n === 1 ? ' has' : 's have'} this role. Give them another role first.`);
    await c.query('DELETE FROM roles WHERE id = $1', [id]);
    await audit(c, req, 'role.deleted', 'role', id, { name: r.name });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- billing (US-1101..1104, simulated gateway)

const billing = requirePermission('billing.manage');

router.get('/billing', billing, async (req, res) => {
  res.json(await tx(req, async (client) => ({
    tenant: (await client.query(`SELECT plan_code, subscription_status, trial_ends_at, current_period_start, current_period_end,
                                        cancel_at_period_end, canceled_at, account_credit_cents, past_due_since FROM tenants`)).rows[0],
    plans: (await client.query('SELECT * FROM plans ORDER BY sort_order')).rows,
    usage: await usage(client),
    invoices: (await client.query(
      `SELECT id, plan_code, kind, lines, subtotal_cents, credit_applied_cents, amount_cents, status, reference, created_at,
              attempts, next_retry_at, last_error, paid_at, period_start::text AS period_start, period_end::text AS period_end
         FROM subscription_invoices ORDER BY created_at DESC LIMIT 24`)).rows,
  })));
});

// US-1104: what a plan change would cost (or credit), and anything blocking it.
router.get('/billing/preview', billing, async (req, res) => {
  res.json(await tx(req, async (client) => {
    const tenant = (await client.query('SELECT * FROM tenants')).rows[0];
    const plans = (await client.query('SELECT * FROM plans ORDER BY sort_order')).rows;
    const { plan, ...change } = previewChange(tenant, plans, String(req.query.plan_code || ''), await usage(client));
    return { ...change, plan_code: plan.code, plan_name: plan.name };
  }));
});

// Mock checkout: a real build would use the payment provider's hosted page.
router.post('/billing/subscribe', billing, async (req, res) => {
  const code = String(req.body?.plan_code || '');
  const out = await tx(req, async (client) => {
    const from = (await client.query('SELECT plan_code, subscription_status FROM tenants')).rows[0];
    const r = await changePlan(client, code, new Date(), { idempotencyKey: req.get('Idempotency-Key') || null });
    await audit(client, req, r.kind === 'new' ? 'billing.subscribed' : `billing.${r.kind}d`, 'plan', code, {
      from: from.plan_code, to: code, amount_cents: r.invoice.amount_cents, credit_added_cents: r.credit_added_cents || 0,
      reference: r.invoice.reference });
    return { plan_code: code, subscription_status: 'active', kind: r.kind, invoice: r.invoice, credit_added_cents: r.credit_added_cents || 0 };
  });
  res.json(out);
});

// US-1105: pay a failed invoice now instead of waiting for the next retry
// (in a real build, after updating the card on the provider's hosted page).
router.post('/billing/invoices/:id/pay', billing, async (req, res) => {
  const id = uuid(req.params.id);
  const inv = await tx(req, (client) => payInvoice(client, id, req.auth.name, { idempotencyKey: req.get('Idempotency-Key') || null }));
  await sendRecoveredMail(inv);
  res.json(inv);
});

// Cancelling keeps the plan until the end of the period already paid for.
router.post('/billing/cancel', billing, async (req, res) => {
  res.json(await tx(req, async (client) => {
    const t = (await client.query(
      `UPDATE tenants SET cancel_at_period_end = true WHERE subscription_status = 'active' AND NOT cancel_at_period_end
       RETURNING current_period_end`)).rows[0];
    if (!t) throw conflict('There is no active subscription to cancel');
    await audit(client, req, 'billing.cancel_scheduled', 'plan', '', { ends_at: t.current_period_end });
    return { cancel_at_period_end: true, current_period_end: t.current_period_end };
  }));
});

router.post('/billing/resume', billing, async (req, res) => {
  res.json(await tx(req, async (client) => {
    const t = (await client.query(
      `UPDATE tenants SET cancel_at_period_end = false WHERE subscription_status = 'active' AND cancel_at_period_end
       RETURNING current_period_end`)).rows[0];
    if (!t) throw conflict('The subscription is not set to cancel');
    await audit(client, req, 'billing.cancel_withdrawn', 'plan', '', {});
    return { cancel_at_period_end: false, current_period_end: t.current_period_end };
  }));
});

// ---------------------------------------------------------------- audit log (US-1201)

// US-1201: newest first, narrowed by action, person, record, free text or date (in the business's time zone).
router.get('/audit', requirePermission('audit.view'), async (req, res) => {
  const limit = int(req.query.limit, { field: 'limit', min: 1, max: 500, required: false }) || 200;
  const text = (name) => str(req.query[name], { field: name, max: 100 }) || null;
  // % and _ typed by a person are letters, not wildcards.
  const like = (v) => v && v.replace(/[\\%_]/g, '\\$&');
  const params = [like(text('action')), like(text('actor')), text('entity_id'), like(text('q')),
    date(req.query.from, null), date(req.query.to, null), limit];
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT a.* FROM audit_log a CROSS JOIN (SELECT timezone FROM tenants) t
      WHERE ($1::text IS NULL OR a.action LIKE $1 || '%')
        AND ($2::text IS NULL OR a.actor_name ILIKE '%' || $2 || '%')
        AND ($3::text IS NULL OR a.entity_id = $3)
        AND ($4::text IS NULL OR concat_ws(' ', a.actor_name, a.action, a.entity, a.entity_id, a.details::text) ILIKE '%' || $4 || '%')
        AND ($5::date IS NULL OR (a.created_at AT TIME ZONE t.timezone)::date >= $5)
        AND ($6::date IS NULL OR (a.created_at AT TIME ZONE t.timezone)::date <= $6)
      ORDER BY a.created_at DESC, a.id DESC LIMIT $7`, params)).rows));
});

// US-1404: where the business's data lives and its backups (always in that region).
router.get('/data-region', requirePermission('settings.manage'), async (req, res) => {
  res.json(await tx(req, async (c) => {
    const region = (await c.query(
      `SELECT r.code, r.name, r.location, r.backup_location FROM tenants t JOIN regions r ON r.code = t.region_code`)).rows[0];
    const backups = (await c.query(
      `SELECT id, region_code, location, object_key, size_bytes, sha256, row_count, status, error, created_at, expires_at, encryption, key_id
         FROM tenant_backups ORDER BY created_at DESC LIMIT 30`)).rows;
    return { region, backups, pinned: true };
  }));
});
router.post('/data-region/backup', requirePermission('settings.manage'), async (req, res) => {
  if (req.auth.storeIds) throw new HttpError(403, 'Only head office can start a backup');
  const { wrapped_key: _wrapped, ...b } = await backupTenant(req.auth.tenantId);
  await tx(req, (c) => audit(c, req, 'backup.requested', 'tenant_backup', b.id, { status: b.status, location: b.location }));
  res.status(b.status === 'completed' ? 201 : 502).json(b.status === 'completed' ? b : { error: `Backup failed: ${b.error}`, ...b });
});

export default router;
