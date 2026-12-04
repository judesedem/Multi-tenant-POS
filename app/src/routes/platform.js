// Internal console for the team running the platform (US-105, US-1301).
// Uses the privileged pool because it deliberately looks across tenants.
import { Router } from 'express';
import { adminPool } from '../db.js';
import { requirePlatformAdmin } from '../auth.js';
import { notFound, str, uuid } from '../http.js';

const router = Router();
router.use(requirePlatformAdmin);

router.get('/tenants', async (_req, res) => {
  const { rows } = await adminPool.query(`
    SELECT t.id, t.slug, t.name, t.business_type, t.currency, t.status, t.plan_code, t.subscription_status,
           t.trial_ends_at, t.created_at,
           (SELECT count(*)::int FROM stores s WHERE s.tenant_id = t.id AND s.active) AS stores,
           (SELECT count(*)::int FROM registers r WHERE r.tenant_id = t.id AND r.active) AS registers,
           (SELECT count(*)::int FROM memberships m WHERE m.tenant_id = t.id AND m.active) AS users,
           (SELECT count(*)::int FROM sales s WHERE s.tenant_id = t.id AND s.sold_at > now() - interval '30 days') AS sales_30d,
           (SELECT max(s.created_at) FROM sales s WHERE s.tenant_id = t.id) AS last_sale_at,
           (SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id
             WHERE m.tenant_id = t.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) AS owner_email
      FROM tenants t ORDER BY t.created_at`);
  const totals = (await adminPool.query(`
    SELECT count(*)::int AS tenants,
           count(*) FILTER (WHERE status = 'active')::int AS active,
           count(*) FILTER (WHERE subscription_status = 'trialing')::int AS trialing,
           coalesce(sum(p.price_cents) FILTER (WHERE t.subscription_status = 'active' AND t.status = 'active'), 0)::int AS mrr_cents
      FROM tenants t JOIN plans p ON p.code = t.plan_code`)).rows[0];
  res.json({ tenants: rows, totals });
});

async function setStatus(req, res, status) {
  const id = uuid(req.params.id);
  const reason = str(req.body?.reason, { field: 'Reason', max: 200 }) || 'not given';
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query('UPDATE tenants SET status = $1 WHERE id = $2 RETURNING id, slug, status', [status, id])).rows[0];
    if (!row) throw notFound('Tenant not found');
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details)
       VALUES ($1, $2, $3, 'tenant', $5, $4)`,
      [id, `Platform: ${req.auth.name}`, `tenant.${status === 'active' ? 'reactivated' : 'suspended'}`, { reason }, String(id)]);
    await client.query('COMMIT');
    res.json(row);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

router.post('/tenants/:id/suspend', (req, res) => setStatus(req, res, 'suspended'));
router.post('/tenants/:id/reactivate', (req, res) => setStatus(req, res, 'active'));

export default router;
