// US-1403: single sign-on with OpenID Connect (authorization code flow with
// PKCE). The identity provider signs an ID token; we check its signature
// against the provider's published keys, the issuer, audience, expiry and
// nonce. Staff are created on their first sign-in when allowed, and their role
// follows their groups at the identity provider.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { adminPool, withAdmin } from './db.js';
import { HttpError, badRequest } from './http.js';
import { createSession } from './auth.js';
import { decryptSecret } from './mfa.js';
import { isEnabled } from './flags.js';

const LOGIN_MINUTES = 10;
const EXCHANGE_MINUTES = 2;
export const BUILTIN = ['manager', 'cashier', 'accountant', 'readonly'];
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const random = (n = 32) => b64url(crypto.randomBytes(n));

/** Identity provider URLs must be https, except on a developer's machine. */
export function checkIdpUrl(value, field = 'URL') {
  let u;
  try { u = new URL(String(value)); } catch { throw badRequest(`${field} is not a valid URL`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const devHttp = process.env.NODE_ENV !== 'production' || process.env.SSO_ALLOW_LOCAL_HTTP === '1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local && devHttp)) {
    throw badRequest(`${field} must use https`);
  }
  return u.toString().replace(/\/$/, '');
}

async function getJson(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000), redirect: 'error' });
  } catch (err) {
    throw new HttpError(502, `Could not reach the identity provider (${err.cause?.code || err.name})`);
  }
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) {
    throw new HttpError(502, `The identity provider answered ${res.status}${body?.error ? `: ${body.error_description || body.error}` : ''}`);
  }
  return body;
}

/** Reads the provider's discovery document. */
export async function discover(issuer) {
  const iss = checkIdpUrl(issuer, 'Issuer');
  const doc = await getJson(`${iss}/.well-known/openid-configuration`);
  if (String(doc.issuer).replace(/\/$/, '') !== iss) throw badRequest(`The provider says its issuer is ${doc.issuer}, not ${iss}`);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    if (!doc[k]) throw badRequest(`The discovery document has no ${k}`);
    checkIdpUrl(doc[k], k);
  }
  return { issuer: iss, authorization_endpoint: doc.authorization_endpoint, token_endpoint: doc.token_endpoint, jwks_uri: doc.jwks_uri };
}

// Signing keys, cached for 10 minutes and refetched when a new key id appears.
const jwksCache = new Map();
async function signingKey(jwksUri, kid) {
  const find = (keys) => keys.find((k) => (!kid || k.kid === kid) && (!k.use || k.use === 'sig'));
  let hit = jwksCache.get(jwksUri);
  if (!hit || hit.at < Date.now() - 600_000 || !find(hit.keys)) {
    hit = { at: Date.now(), keys: (await getJson(jwksUri)).keys || [] };
    jwksCache.set(jwksUri, hit);
  }
  const jwk = find(hit.keys);
  if (!jwk) throw new HttpError(401, 'The sign-in was signed with a key the identity provider does not publish');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}
export const clearJwksCache = () => jwksCache.clear();

/** Finds the enabled connection for an email address's domain. */
export async function connectionForEmail(email) {
  const domain = String(email || '').trim().toLowerCase().split('@')[1];
  if (!domain) return null;
  const c = (await adminPool.query(
    `SELECT c.*, t.slug, t.status AS tenant_status FROM sso_connections c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.enabled AND $1 = ANY (c.email_domains) AND t.closed_at IS NULL`, [domain])).rows[0];
  if (!c || !(await isEnabled(c.tenant_id, 'sso'))) return null;
  return c;
}

/** Starts a sign-in: returns the identity provider URL to send the browser to. */
export async function startLogin(conn, redirectUri, loginHint = '') {
  const state = random();
  const nonce = random();
  const verifier = random(48);
  await adminPool.query('DELETE FROM sso_logins WHERE created_at < now() - interval \'1 day\'');
  await adminPool.query('INSERT INTO sso_logins (state, connection_id, nonce, code_verifier) VALUES ($1, $2, $3, $4)',
    [state, conn.id, nonce, verifier]);
  const u = new URL(conn.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: conn.client_id, redirect_uri: redirectUri, scope: 'openid email profile',
    state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString();
  return u.toString();
}

/** Checks the ID token. Returns its claims. */
export async function verifyIdToken(conn, idToken, nonce) {
  const header = jwt.decode(idToken, { complete: true })?.header;
  if (!header) throw new HttpError(401, 'The identity provider did not send a valid ID token');
  const key = await signingKey(conn.jwks_uri, header.kid);
  let claims;
  try {
    claims = jwt.verify(idToken, key, { algorithms: ['RS256', 'ES256', 'PS256'], issuer: conn.issuer, audience: conn.client_id, clockTolerance: 60 });
  } catch (err) {
    throw new HttpError(401, `The ID token was refused: ${err.message}`);
  }
  if (claims.nonce !== nonce) throw new HttpError(401, 'The ID token does not belong to this sign-in');
  return claims;
}

/** First mapping whose group the person is in, else the default role, else null. */
export function roleFor(conn, groups) {
  const mine = new Set((Array.isArray(groups) ? groups : groups ? [groups] : []).map(String));
  for (const m of conn.role_mappings || []) {
    if (mine.has(m.group)) return m.role_id ? { role: 'custom', role_id: m.role_id } : { role: m.role, role_id: null };
  }
  return conn.default_role ? { role: conn.default_role, role_id: null } : null;
}

async function tenantAudit(c, tenantId, memberId, actor, action, entityId, details) {
  await c.query(`INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details)
                 VALUES ($1, $2, $3, $4, 'membership', $5, $6)`, [tenantId, memberId, actor, action, String(entityId || ''), details]);
}

/**
 * Finds or creates the person's membership from the verified claims.
 * Returns { user_id, member_id, tenant_id, provisioned, role_changed }.
 */
export async function resolveMember(conn, claims) {
  const email = String(claims.email || '').trim().toLowerCase();
  if (!email || !claims.sub) throw new HttpError(401, 'The identity provider did not share an email address');
  if (claims.email_verified === false) throw new HttpError(401, 'Your email address is not verified at your identity provider');
  if (!conn.email_domains.includes(email.split('@')[1])) throw new HttpError(403, `${email} is not on a domain this business signs in with`);
  const name = String(claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || email.split('@')[0]).slice(0, 120);
  const mapped = roleFor(conn, claims[conn.groups_claim]);
  const actor = `${name} (single sign-on)`;

  return withAdmin(async (c) => {
    const tenant = (await c.query('SELECT status, plan_code FROM tenants WHERE id = $1', [conn.tenant_id])).rows[0];
    if (tenant.status === 'suspended') throw new HttpError(403, 'This business account is suspended. Please contact support.');
    if (mapped?.role_id && !(await c.query('SELECT 1 FROM roles WHERE id = $1 AND tenant_id = $2', [mapped.role_id, conn.tenant_id])).rowCount) {
      throw new HttpError(403, 'Your group is mapped to a role that no longer exists. Ask your administrator.');
    }
    let user = (await c.query('SELECT id FROM users WHERE email = $1', [email])).rows[0];
    let m = user && (await c.query('SELECT * FROM memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE', [conn.tenant_id, user.id])).rows[0];
    if (m) {
      if (!m.active) throw new HttpError(403, 'Your account at this business is switched off. Ask your manager.');
      if (m.sso_subject && m.sso_subject !== String(claims.sub)) throw new HttpError(403, 'This account is linked to a different identity. Ask your administrator.');
      let roleChanged = null;
      if (m.role !== 'owner' && conn.sync_roles) {
        if (!mapped) throw new HttpError(403, 'You are not in a group that has access to TillCloud. Ask your administrator.');
        if (mapped.role !== m.role || (mapped.role_id || null) !== (m.role_id || null)) {
          await c.query('UPDATE memberships SET role = $1, role_id = $2 WHERE id = $3', [mapped.role, mapped.role_id, m.id]);
          // A role change ends their other sessions, as it does when a manager changes it.
          await c.query("UPDATE sessions SET revoked_at = now(), revoked_reason = 'role changed at the identity provider' WHERE member_id = $1 AND revoked_at IS NULL", [m.id]);
          roleChanged = { from: m.role_id ? 'custom' : m.role, to: mapped.role_id ? 'custom' : mapped.role, role_id: mapped.role_id };
          await tenantAudit(c, conn.tenant_id, m.id, actor, 'sso.role_changed', m.id, { email, ...roleChanged });
        }
      }
      if (!m.sso_subject) await c.query('UPDATE memberships SET sso_subject = $1 WHERE id = $2', [String(claims.sub), m.id]);
      return { user_id: user.id, member_id: m.id, tenant_id: conn.tenant_id, provisioned: false, role_changed: roleChanged };
    }
    // Just-in-time: a new member, with the role from their groups.
    if (!conn.jit_enabled) throw new HttpError(403, 'You do not have an account at this business yet. Ask your manager to add you.');
    if (!mapped) throw new HttpError(403, 'You are not in a group that has access to TillCloud. Ask your administrator.');
    const plan = (await c.query('SELECT p.* FROM plans p WHERE code = $1', [tenant.plan_code])).rows[0];
    const users = (await c.query('SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND active', [conn.tenant_id])).rows[0].n;
    if (users >= plan.max_users) throw new HttpError(402, 'This business has reached the number of staff its plan allows. Ask your administrator.');
    if (!user) {
      // No usable password: they sign in through their identity provider (or reset one later).
      user = (await c.query(`INSERT INTO users (email, password_hash, full_name, email_verified_at) VALUES ($1, $2, $3, now()) RETURNING id`,
        [email, await bcrypt.hash(random(), 10), name])).rows[0];
    }
    m = (await c.query(`INSERT INTO memberships (tenant_id, user_id, role, role_id, sso_subject) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [conn.tenant_id, user.id, mapped.role, mapped.role_id, String(claims.sub)])).rows[0];
    await tenantAudit(c, conn.tenant_id, m.id, actor, 'sso.user_provisioned', m.id, { email, role: mapped.role, role_id: mapped.role_id });
    return { user_id: user.id, member_id: m.id, tenant_id: conn.tenant_id, provisioned: true, role_changed: null };
  });
}

/**
 * The provider sent the browser back with ?code&state. Exchanges the code,
 * verifies the ID token, signs the person in and returns a one-time code the
 * app swaps for its session.
 */
export async function completeLogin(req, { state, code, error, error_description: errorDescription }, redirectUri) {
  const login = (await adminPool.query(
    `UPDATE sso_logins SET completed_at = now() WHERE state = $1 AND completed_at IS NULL
        AND created_at > now() - make_interval(mins => ${LOGIN_MINUTES}) RETURNING *`, [String(state || '')])).rows[0];
  if (!login) throw new HttpError(400, 'This sign-in has expired or was already used. Start again.');
  const conn = (await adminPool.query('SELECT * FROM sso_connections WHERE id = $1', [login.connection_id])).rows[0];
  try {
    if (error) throw new HttpError(401, `Your identity provider refused the sign-in: ${errorDescription || error}`);
    if (!conn?.enabled || !(await isEnabled(conn.tenant_id, 'sso'))) throw new HttpError(403, 'Single sign-on is switched off for this business');
    const tokens = await getJson(conn.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: String(code || ''), redirect_uri: redirectUri,
        client_id: conn.client_id, client_secret: conn.client_secret_enc ? decryptSecret(conn.client_secret_enc) : '',
        code_verifier: login.code_verifier }),
    });
    if (!tokens.id_token) throw new HttpError(401, 'The identity provider did not send an ID token');
    const claims = await verifyIdToken(conn, tokens.id_token, login.nonce);
    const who = await resolveMember(conn, claims);
    const token = await createSession(req, { userId: who.user_id, tenantId: who.tenant_id, memberId: who.member_id,
      scope: 'tenant', method: 'sso', mfa: true });
    const exchange = random();
    await adminPool.query('UPDATE sso_logins SET exchange_code = $2, session_token = $3 WHERE state = $1', [login.state, exchange, token]);
    await adminPool.query("UPDATE sso_connections SET last_login_at = now(), last_error = '' WHERE id = $1", [conn.id]);
    await adminPool.query(`INSERT INTO audit_log (tenant_id, member_id, actor_name, action, entity, entity_id, details)
                           SELECT $1, $2::uuid, u.full_name, 'sso.login', 'membership', $2::text, $3 FROM users u WHERE u.id = $4`,
    [who.tenant_id, who.member_id, { email: claims.email, provisioned: who.provisioned }, who.user_id]);
    return { exchange_code: exchange, ...who };
  } catch (err) {
    if (conn) await adminPool.query('UPDATE sso_connections SET last_error = $2 WHERE id = $1', [conn.id, String(err.message).slice(0, 300)]);
    throw err;
  }
}

/** Swaps the one-time code for the session token (once, within 2 minutes). */
export async function exchange(code) {
  const row = (await adminPool.query(
    `UPDATE sso_logins l SET used_at = now(), session_token = NULL
       FROM (SELECT state, session_token FROM sso_logins WHERE exchange_code = $1 AND used_at IS NULL
                AND completed_at > now() - make_interval(mins => ${EXCHANGE_MINUTES}) FOR UPDATE) o
      WHERE l.state = o.state RETURNING o.session_token`, [String(code || '')])).rows[0];
  if (!row?.session_token) throw new HttpError(401, 'This sign-in link has expired. Sign in again.');
  return row.session_token;
}

/** Password sign-in is refused for staff the business signs in through SSO (owners keep theirs). */
export async function ssoRequiredFor(tenantId, email, baseRole) {
  if (baseRole === 'owner') return false;
  const domain = String(email).split('@')[1];
  const c = (await adminPool.query('SELECT 1 FROM sso_connections WHERE tenant_id = $1 AND enabled AND enforce AND $2 = ANY (email_domains)',
    [tenantId, domain])).rowCount;
  return c > 0 && await isEnabled(tenantId, 'sso');
}
