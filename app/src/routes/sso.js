// US-1403: single sign-on. Public endpoints start and finish a sign-in;
// the business's connection is managed in Settings (Enterprise plan).
import { Router } from 'express';
import { config } from '../config.js';
import { adminPool } from '../db.js';
import { authenticate, requirePermission } from '../auth.js';
import { requireFeature } from '../flags.js';
import { HttpError, audit, badRequest, notFound, str, tx, uuid } from '../http.js';
import { encryptSecret } from '../mfa.js';
import { BUILTIN, checkIdpUrl, clearJwksCache, completeLogin, connectionForEmail, discover, exchange, startLogin } from '../sso.js';

export const redirectUri = () => `${config.appUrl}/api/sso/callback`;

// ---------------------------------------------------------------- public: signing in

export const publicRouter = Router();

// Which way to sign in for this email; with SSO, where to send the browser.
publicRouter.post('/start', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw badRequest('Enter your work email address');
  const conn = await connectionForEmail(email);
  if (!conn) throw notFound('Single sign-on is not set up for that email address. Sign in with your password.');
  if (conn.tenant_status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
  res.json({ url: await startLogin(conn, redirectUri(), email), business: conn.slug });
});

// The identity provider sends the browser back here.
publicRouter.get('/callback', async (req, res) => {
  try {
    const r = await completeLogin(req, req.query, redirectUri());
    res.redirect(302, `/#/sso/${encodeURIComponent(r.exchange_code)}`);
  } catch (err) {
    if (!err.status || err.status >= 500 && err.status !== 502) console.error('[sso] callback failed', err);
    res.redirect(302, `/#/sso/error/${encodeURIComponent(err.status && err.status < 500 || err.status === 502 ? err.message : 'Single sign-on failed. Try again.')}`);
  }
});

// The app swaps the one-time code for its session.
publicRouter.post('/exchange', async (req, res) => {
  res.json({ token: await exchange(req.body?.code) });
});

// ---------------------------------------------------------------- settings

const router = Router();
router.use(authenticate, requirePermission('settings.manage'), requireFeature('sso'));
router.use((req, _res, next) => next(req.auth.storeIds ? new HttpError(403, 'Only head office can manage single sign-on') : undefined));

const view = (c) => (c ? {
  id: c.id, name: c.name, issuer: c.issuer, client_id: c.client_id, has_secret: Boolean(c.client_secret_enc),
  authorization_endpoint: c.authorization_endpoint, token_endpoint: c.token_endpoint, jwks_uri: c.jwks_uri,
  email_domains: c.email_domains, groups_claim: c.groups_claim, role_mappings: c.role_mappings, default_role: c.default_role,
  jit_enabled: c.jit_enabled, sync_roles: c.sync_roles, enforce: c.enforce, enabled: c.enabled,
  last_login_at: c.last_login_at, last_error: c.last_error, updated_at: c.updated_at,
} : null);

router.get('/connection', async (req, res) => {
  const c = await tx(req, async (cl) => (await cl.query('SELECT * FROM sso_connections')).rows[0]);
  const members = await tx(req, async (cl) => (await cl.query(
    'SELECT count(*) FILTER (WHERE sso_subject IS NOT NULL)::int AS linked FROM memberships WHERE active')).rows[0]);
  res.json({ connection: view(c), redirect_uri: redirectUri(), builtin_roles: BUILTIN, linked_staff: members.linked });
});

router.post('/discover', async (req, res) => {
  res.json(await discover(req.body?.issuer));
});

function domains(value) {
  const list = (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/))
    .map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  for (const d of list) {
    if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(d)) throw badRequest(`${d} is not a valid email domain`);
    if (['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'icloud.com'].includes(d)) throw badRequest(`${d} is a public email domain; use your company's own`);
  }
  if (!list.length) throw badRequest('Add at least one email domain, like mycompany.com');
  return [...new Set(list)];
}

router.put('/connection', async (req, res) => {
  const b = req.body || {};
  const issuer = checkIdpUrl(b.issuer, 'Issuer');
  const ends = Object.fromEntries(['authorization_endpoint', 'token_endpoint', 'jwks_uri'].map((k) => [k, checkIdpUrl(b[k], k.replace(/_/g, ' '))]));
  const clientId = str(b.client_id, { field: 'Client ID', required: true, max: 300 });
  const doms = domains(b.email_domains);
  const groupsClaim = str(b.groups_claim, { field: 'Groups claim', max: 80 }) || 'groups';
  const defaultRole = b.default_role ? String(b.default_role) : null;
  if (defaultRole && !BUILTIN.includes(defaultRole)) throw badRequest(`Default role must be one of ${BUILTIN.join(', ')}`);
  const out = await tx(req, async (c) => {
    const mappings = [];
    for (const m of Array.isArray(b.role_mappings) ? b.role_mappings : []) {
      const group = str(m?.group, { field: 'Group', required: true, max: 200 });
      if (m.role_id) {
        const id = uuid(m.role_id, 'role_id');
        if (!(await c.query('SELECT 1 FROM roles WHERE id = $1', [id])).rowCount) throw notFound('Role not found');
        mappings.push({ group, role_id: id });
      } else {
        if (!BUILTIN.includes(m?.role)) throw badRequest(`Map ${group} to one of ${BUILTIN.join(', ')} or a custom role. Owners are never assigned by SSO.`);
        mappings.push({ group, role: m.role });
      }
    }
    // A domain signs in to one business only.
    const taken = (await adminPool.query('SELECT unnest(email_domains) AS d FROM sso_connections WHERE tenant_id <> $1 AND email_domains && $2::text[]',
      [req.auth.tenantId, doms])).rows.map((r) => r.d).filter((d) => doms.includes(d));
    if (taken.length) throw new HttpError(409, `${taken.join(', ')} already signs in to another business`);
    const before = (await c.query('SELECT * FROM sso_connections')).rows[0];
    const enabled = b.enabled === undefined ? before?.enabled ?? false : Boolean(b.enabled);
    const secret = b.client_secret ? encryptSecret(String(b.client_secret)) : before?.client_secret_enc || '';
    const row = (await c.query(
      `INSERT INTO sso_connections (tenant_id, name, issuer, client_id, client_secret_enc, authorization_endpoint, token_endpoint, jwks_uri,
                                    email_domains, groups_claim, role_mappings, default_role, jit_enabled, sync_roles, enforce, enabled)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (tenant_id) DO UPDATE SET name = $1, issuer = $2, client_id = $3, client_secret_enc = $4, authorization_endpoint = $5,
         token_endpoint = $6, jwks_uri = $7, email_domains = $8, groups_claim = $9, role_mappings = $10, default_role = $11,
         jit_enabled = $12, sync_roles = $13, enforce = $14, enabled = $15, updated_at = now()
       RETURNING *`,
      [str(b.name, { field: 'Name', max: 80 }) || 'Single sign-on', issuer, clientId, secret, ends.authorization_endpoint, ends.token_endpoint,
        ends.jwks_uri, doms, groupsClaim, JSON.stringify(mappings), defaultRole, b.jit_enabled !== false, b.sync_roles !== false,
        Boolean(b.enforce) && enabled, enabled])).rows[0];
    await audit(c, req, before ? 'sso.updated' : 'sso.created', 'sso_connection', row.id, {
      issuer, email_domains: doms, role_mappings: mappings, default_role: defaultRole, jit: row.jit_enabled, sync_roles: row.sync_roles,
      enforce: row.enforce, enabled, secret_changed: Boolean(b.client_secret) });
    return row;
  });
  clearJwksCache();
  res.json(view(out));
});

router.delete('/connection', async (req, res) => {
  await tx(req, async (c) => {
    const row = (await c.query('DELETE FROM sso_connections RETURNING id, issuer')).rows[0];
    if (!row) throw notFound('Single sign-on is not set up');
    await audit(c, req, 'sso.deleted', 'sso_connection', row.id, { issuer: row.issuer });
  });
  res.status(204).end();
});

export default router;
