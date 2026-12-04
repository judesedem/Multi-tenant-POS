// US-1302: support agents signing in as a business's user, with a reason, a
// time limit, a notice to the business's owners, and a record of every
// request made. What they may not do is in auth.js (impersonationRefuses).
import { adminPool, withAdmin } from './db.js';
import { signToken } from './auth.js';
import { HttpError, badRequest, notFound, str } from './http.js';
import { sendMail } from './mailer.js';
import { config } from './config.js';
import { sqlHasPermission, sqlHasPermissionParams } from './permissions.js';

export const DEFAULT_MINUTES = 30;
export const MAX_MINUTES = 60;

const tenantAudit = (c, tenantId, actor, action, impersonationId, details) => c.query(
  `INSERT INTO audit_log (tenant_id, actor_name, action, entity, entity_id, details, impersonation_id)
   VALUES ($1, $2, $3, 'impersonation', $4, $5, $6)`,
  [tenantId, actor, action, String(impersonationId), details, impersonationId]);

/** Starts an impersonation; returns the session token for it. */
export async function startImpersonation(req, { tenantId, memberId, reason, minutes }) {
  const why = str(reason, { field: 'Reason', max: 500 });
  if (why.length < 10) throw badRequest('Give a reason of at least 10 characters (e.g. the ticket and the problem)');
  const mins = minutes == null || minutes === '' ? DEFAULT_MINUTES : Number(minutes);
  if (!Number.isInteger(mins) || mins < 5 || mins > MAX_MINUTES) throw badRequest(`Choose between 5 and ${MAX_MINUTES} minutes`);

  const { imp, owners } = await withAdmin(async (c) => {
    const m = (await c.query(
      `SELECT m.id, m.user_id, u.full_name, t.id AS tenant_id, t.name AS business, t.status
         FROM memberships m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id
        WHERE m.id = $1 AND m.tenant_id = $2 AND m.active`, [memberId, tenantId])).rows[0];
    if (!m) throw notFound('That person is not an active member of this business');
    if (m.status !== 'active') throw new HttpError(409, 'The business is suspended; reactivate it first');
    if (m.user_id === req.auth.userId) throw badRequest('Sign in as yourself instead');
    const row = (await c.query(
      `INSERT INTO impersonations (admin_user_id, admin_name, tenant_id, member_id, member_name, reason, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)) RETURNING *`,
      [req.auth.userId, req.auth.name, tenantId, memberId, m.full_name, why, mins])).rows[0];
    row.business = m.business;
    const session = (await c.query(
      `INSERT INTO sessions (user_id, tenant_id, member_id, scope, method, user_agent, ip, expires_at, impersonation_id)
       VALUES ($1, $2, $3, 'tenant', 'impersonation', $4, $5, $6, $7) RETURNING id`,
      [m.user_id, tenantId, memberId, String(req.get('user-agent') || '').slice(0, 200), String(req.ip || ''), row.expires_at, row.id])).rows[0];
    row.token = signToken({ scope: 'tenant', sid: session.id, uid: m.user_id, tid: tenantId, mid: memberId });
    await tenantAudit(c, tenantId, `${req.auth.name} (TillCloud support)`, 'support.impersonation_started', row.id,
      { as: m.full_name, reason: why, minutes: mins, expires_at: row.expires_at });
    const to = (await c.query(
      `SELECT u.email, u.full_name FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = $3 AND m.active AND ${sqlHasPermission('m', 1)}`,
      [...sqlHasPermissionParams('settings.manage'), tenantId])).rows;
    return { imp: row, owners: to };
  });
  for (const o of owners) {
    await sendMail({
      to: o.email,
      subject: `TillCloud support signed in to ${imp.business} as ${imp.member_name}`,
      text: `Hi ${o.full_name},\n\n${imp.admin_name} from TillCloud support signed in to ${imp.business} as ${imp.member_name} `
        + `to look into a problem, for up to ${mins} minutes (until ${imp.expires_at.toISOString().slice(11, 16)} UTC).\n\n`
        + `Reason given: ${why}\n\nEverything done during this session is recorded in Settings → Audit log. Support cannot change `
        + `passwords, staff, billing, API keys or webhooks, or export customer data.\n\nIf you did not expect this, reply to this email.\n`
        + `${config.appUrl}\n`,
    }).catch((err) => console.error('[impersonation] notice failed', err));
  }
  const { token, ...rest } = imp;
  return { token, impersonation: rest };
}

/** Ends an impersonation now (by the agent, or by the platform team). */
export async function endImpersonation(id, reason, actor) {
  return withAdmin(async (c) => {
    const imp = (await c.query(
      `UPDATE impersonations SET ended_at = now(), ended_reason = $2 WHERE id = $1 AND ended_at IS NULL RETURNING *`, [id, reason])).rows[0];
    if (!imp) return null;
    await c.query("UPDATE sessions SET revoked_at = now(), revoked_reason = 'impersonation ended' WHERE impersonation_id = $1 AND revoked_at IS NULL", [id]);
    const n = (await c.query('SELECT count(*)::int AS n FROM impersonation_actions WHERE impersonation_id = $1', [id])).rows[0].n;
    await tenantAudit(c, imp.tenant_id, actor, 'support.impersonation_ended', id, { reason, requests: n });
    return imp;
  });
}

export async function listImpersonations() {
  return (await adminPool.query(
    `SELECT i.*, t.name AS tenant_name, t.slug,
            CASE WHEN i.ended_at IS NOT NULL THEN 'ended' WHEN i.expires_at <= now() THEN 'expired' ELSE 'active' END AS state,
            (SELECT count(*)::int FROM impersonation_actions a WHERE a.impersonation_id = i.id) AS requests,
            (SELECT count(*)::int FROM impersonation_actions a WHERE a.impersonation_id = i.id AND a.method <> 'GET') AS changes
       FROM impersonations i JOIN tenants t ON t.id = i.tenant_id ORDER BY i.started_at DESC LIMIT 100`)).rows;
}
