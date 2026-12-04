import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { adminPool, withAdmin } from '../db.js';
import { requirePermission, revokeSessions } from '../auth.js';
import { HttpError, audit, badRequest, conflict, notFound, str, tx, uuid, int } from '../http.js';
import { ROLES } from '../permissions.js';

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
  };
  if (!/^[A-Z]{3}$/.test(fields.currency)) throw badRequest('Currency must be a 3-letter ISO code');
  const tenant = await tx(req, async (client) => {
    const current = (await client.query('SELECT currency FROM tenants')).rows[0];
    if (current.currency !== fields.currency) {
      const sold = (await client.query('SELECT 1 FROM sales LIMIT 1')).rowCount;
      if (sold) throw conflict('Currency cannot be changed after the first sale. Contact support for help.');
    }
    if (!(await client.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [fields.timezone])).rowCount) {
      throw badRequest(`Unknown timezone ${fields.timezone}`);
    }
    const row = (await client.query(
      `UPDATE tenants SET name=$1, address=$2, phone=$3, receipt_header=$4, receipt_footer=$5, timezone=$6, currency=$7,
              allow_negative_stock=$8
       RETURNING id, name`, Object.values(fields))).rows[0];
    await audit(client, req, 'settings.updated', 'tenant', row.id, fields);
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

// ---------------------------------------------------------------- stores & registers (US-301)

router.get('/stores', async (req, res) => {
  res.json(await tx(req, async (client) => ({
    stores: (await client.query('SELECT * FROM stores ORDER BY created_at')).rows,
    registers: (await client.query('SELECT * FROM registers ORDER BY created_at')).rows,
  })));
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

router.get('/staff', requirePermission('staff.manage'), async (req, res) => {
  const rows = await tx(req, async (c) => (await c.query(
    `SELECT m.id, m.role, m.active, (m.pin_hash IS NOT NULL) AS has_pin, m.created_at, u.full_name, u.email,
            (u.totp_enabled_at IS NOT NULL) AS mfa_enabled
       FROM memberships m JOIN users u ON u.id = m.user_id ORDER BY m.active DESC, u.full_name`)).rows);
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
    const m = (await c.query('SELECT id, role FROM memberships WHERE id = $1', [id])).rows[0];
    if (!m) throw notFound('Staff member not found');
    if (m.role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can sign out another owner');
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

function checkRoleChange(req, role) {
  if (!ROLES[role]) throw badRequest('Unknown role');
  if (role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can grant the owner role');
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
  const role = String(req.body?.role || 'cashier');
  checkRoleChange(req, role);
  const pin = req.body?.pin ? String(req.body.pin) : null;
  if (pin && !/^\d{4,6}$/.test(pin)) throw badRequest('PIN must be 4 to 6 digits');

  // Users are global, so the user row is written with the privileged pool; the
  // membership is then written under the tenant's RLS context.
  let tempPassword = null;
  const userId = await withAdmin(async (client) => {
    const existing = (await client.query('SELECT id FROM users WHERE email = $1', [email])).rows[0];
    if (existing) return existing.id;
    tempPassword = crypto.randomBytes(6).toString('base64url');
    return (await client.query('INSERT INTO users (email, password_hash, full_name) VALUES ($1, $2, $3) RETURNING id',
      [email, await bcrypt.hash(tempPassword, 10), fullName])).rows[0].id;
  });

  const member = await tx(req, async (client) => {
    await enforceLimit(client, 'users');
    if (pin && await pinInUse(client, pin)) throw conflict('That PIN is already used by someone else');
    const row = (await client.query(
      `INSERT INTO memberships (tenant_id, user_id, role, pin_hash) VALUES (current_tenant_id(), $1, $2, $3)
       ON CONFLICT (tenant_id, user_id) DO NOTHING RETURNING id, role`,
      [userId, role, pin ? await bcrypt.hash(pin, 10) : null])).rows[0];
    if (!row) throw conflict('That person is already on your staff');
    await audit(client, req, 'staff.added', 'membership', row.id, { email, role });
    return row;
  });
  res.status(201).json({ ...member, email, temp_password: tempPassword });
});

router.put('/staff/:id', requirePermission('staff.manage'), async (req, res) => {
  const id = uuid(req.params.id);
  const changes = {};
  const out = await tx(req, async (client) => {
    const current = (await client.query('SELECT * FROM memberships WHERE id = $1', [id])).rows[0];
    if (!current) throw notFound('Staff member not found');
    if (current.role === 'owner' && req.auth.role !== 'owner') throw new HttpError(403, 'Only an owner can change another owner');
    let { role, active, pin_hash: pinHash } = current;
    if (req.body?.role !== undefined && req.body.role !== role) {
      checkRoleChange(req, req.body.role);
      role = req.body.role;
      changes.role = role;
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
    if (current.role === 'owner' && (role !== 'owner' || !active)) {
      const owners = (await client.query("SELECT count(*)::int AS n FROM memberships WHERE role = 'owner' AND active")).rows[0].n;
      if (owners <= 1) throw conflict('A business must keep at least one active owner');
    }
    await client.query('UPDATE memberships SET role=$1, active=$2, pin_hash=$3 WHERE id=$4', [role, active, pinHash, id]);
    await audit(client, req, 'staff.updated', 'membership', id, changes);
    return { id, role, active };
  });
  res.json(out);
});

// ---------------------------------------------------------------- billing (US-1101..1104, mock gateway)

router.get('/billing', requirePermission('billing.manage'), async (req, res) => {
  res.json(await tx(req, async (client) => ({
    tenant: (await client.query('SELECT plan_code, subscription_status, trial_ends_at FROM tenants')).rows[0],
    plans: (await client.query('SELECT * FROM plans ORDER BY sort_order')).rows,
    usage: (await client.query(`SELECT
        (SELECT count(*)::int FROM stores WHERE active) AS stores,
        (SELECT count(*)::int FROM registers WHERE active) AS registers,
        (SELECT count(*)::int FROM memberships WHERE active) AS users`)).rows[0],
    invoices: (await client.query('SELECT * FROM subscription_invoices ORDER BY created_at DESC LIMIT 24')).rows,
  })));
});

// Mock checkout: a real build would redirect to the payment provider's hosted
// page and activate the plan from its webhook.
router.post('/billing/subscribe', requirePermission('billing.manage'), async (req, res) => {
  const code = String(req.body?.plan_code || '');
  const out = await tx(req, async (client) => {
    const plan = (await client.query('SELECT * FROM plans WHERE code = $1', [code])).rows[0];
    if (!plan) throw badRequest('Unknown plan');
    const usage = (await client.query(`SELECT
        (SELECT count(*)::int FROM stores WHERE active) AS stores,
        (SELECT count(*)::int FROM registers WHERE active) AS registers,
        (SELECT count(*)::int FROM memberships WHERE active) AS users`)).rows[0];
    for (const k of ['stores', 'registers', 'users']) {
      if (usage[k] > plan[`max_${k}`]) {
        throw conflict(`You have ${usage[k]} ${k}, but ${plan.name} allows ${plan[`max_${k}`]}. Remove some first.`);
      }
    }
    await client.query("UPDATE tenants SET plan_code = $1, subscription_status = 'active'", [code]);
    const ref = `MOCK-SUB-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    await client.query(
      `INSERT INTO subscription_invoices (tenant_id, plan_code, amount_cents, period_start, period_end, reference)
       VALUES (current_tenant_id(), $1, $2, current_date, current_date + interval '1 month', $3)`,
      [code, plan.price_cents, ref]);
    await audit(client, req, 'billing.subscribed', 'plan', code, { reference: ref, amount_cents: plan.price_cents });
    return { plan_code: code, subscription_status: 'active', reference: ref };
  });
  res.json(out);
});

// ---------------------------------------------------------------- audit log (US-1201)

router.get('/audit', requirePermission('audit.view'), async (req, res) => {
  const limit = int(req.query.limit, { field: 'limit', min: 1, max: 500, required: false }) || 200;
  const q = req.query.action ? String(req.query.action) : null;
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT * FROM audit_log WHERE ($1::text IS NULL OR action LIKE $1 || '%') ORDER BY created_at DESC, id DESC LIMIT $2`,
    [q, limit])).rows));
});

export default router;
