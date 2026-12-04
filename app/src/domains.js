// US-107: custom domains. The business adds a TXT record to prove it owns the
// domain, and a CNAME pointing at TillCloud to route it here. Once the TXT
// record is seen, a TLS certificate is issued automatically and renewed 30
// days before it expires. Certificate issuance stands in for ACME (Let's
// Encrypt) and is simulated; DNS lookups are real unless a test replaces them.
import dns from 'node:dns';
import crypto from 'node:crypto';
import { adminPool } from './db.js';
import { badRequest } from './http.js';

export const CNAME_TARGET = process.env.CUSTOM_DOMAIN_TARGET || 'custom.tillcloud.app';
const PLATFORM_DOMAINS = ['tillcloud.app', 'tillcloud.test', 'localhost'];
const VERIFY_WINDOW_DAYS = 7;
const CERT_DAYS = 90;
const RENEW_BEFORE_DAYS = 30;

/** Lower-cased hostname, or a 400 explaining what is wrong. */
export function normaliseDomain(input) {
  const d = String(input || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!d) throw badRequest('Enter a domain, like pos.mybusiness.com');
  if (d.length > 253 || !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(d)) {
    throw badRequest('That is not a valid domain name');
  }
  if (PLATFORM_DOMAINS.some((p) => d === p || d.endsWith(`.${p}`))) throw badRequest('Use a domain your business owns');
  return d;
}

export const txtName = (domain) => `_tillcloud-challenge.${domain}`;
export const txtValue = (token) => `tillcloud-verify=${token}`;
export const newToken = () => crypto.randomBytes(16).toString('hex');

/** DNS lookups; tests replace them. */
export const resolver = {
  txt: (name) => dns.promises.resolveTxt(name),
  cname: (name) => dns.promises.resolveCname(name),
};

/** Looks the records up. Returns { verified, cname_ok, error }. */
export async function checkDns(domain, token) {
  let records = [];
  try {
    records = (await resolver.txt(txtName(domain))).map((r) => r.join(''));
  } catch (err) {
    return { verified: false, cname_ok: false, error: err.code === 'ENOTFOUND' || err.code === 'ENODATA'
      ? `No TXT record found at ${txtName(domain)} yet. DNS changes can take up to an hour.` : `DNS lookup failed (${err.code || err.message})` };
  }
  const verified = records.includes(txtValue(token));
  let cnameOk = false;
  try {
    cnameOk = (await resolver.cname(domain)).map((c) => c.toLowerCase().replace(/\.$/, '')).includes(CNAME_TARGET);
  } catch { /* checked separately below */ }
  return {
    verified,
    cname_ok: cnameOk,
    error: verified ? (cnameOk ? '' : `Verified. Now point ${domain} at ${CNAME_TARGET} with a CNAME record so visitors reach TillCloud.`)
      : `The TXT record at ${txtName(domain)} does not contain ${txtValue(token)}.`,
  };
}

/** Stands in for an ACME client (Let's Encrypt). `failNext` makes issuance fail. */
export const acme = {
  failNext: 0,
  issued: [],
  async issue(domain) {
    if (this.failNext > 0) { this.failNext--; throw new Error('Certificate authority could not complete the HTTP challenge (simulated)'); }
    const issuedAt = new Date();
    this.issued.push(domain);
    console.log(`[domains] (simulated) TLS certificate issued for ${domain}`);
    return { issued_at: issuedAt, expires_at: new Date(issuedAt.getTime() + CERT_DAYS * 86_400_000) };
  },
};

async function issueCert(row) {
  await adminPool.query("UPDATE custom_domains SET cert_status = 'issuing', cert_error = '' WHERE id = $1", [row.id]);
  try {
    const c = await acme.issue(row.domain);
    await adminPool.query("UPDATE custom_domains SET cert_status = 'issued', cert_issued_at = $2, cert_expires_at = $3 WHERE id = $1",
      [row.id, c.issued_at, c.expires_at]);
    return 'issued';
  } catch (err) {
    // A renewal that fails keeps the current certificate until it expires.
    await adminPool.query(
      `UPDATE custom_domains SET cert_status = CASE WHEN cert_expires_at > now() THEN 'issued' ELSE 'failed' END, cert_error = $2 WHERE id = $1`,
      [row.id, String(err.message).slice(0, 300)]);
    return 'failed';
  }
}

/** Checks one domain now; issues its certificate once verified. */
export async function verifyDomain(id) {
  const row = (await adminPool.query('SELECT * FROM custom_domains WHERE id = $1', [id])).rows[0];
  if (!row) return null;
  const r = await checkDns(row.domain, row.verification_token);
  await adminPool.query(
    `UPDATE custom_domains SET last_checked_at = now(), check_error = $2,
            status = CASE WHEN $3 THEN 'verified' ELSE status END, verified_at = CASE WHEN $3 AND verified_at IS NULL THEN now() ELSE verified_at END
      WHERE id = $1`, [id, r.error, r.verified]);
  if (r.verified && ['none', 'failed'].includes(row.cert_status)) await issueCert(row);
  return { ...r, ...(await adminPool.query('SELECT status, cert_status, cert_expires_at FROM custom_domains WHERE id = $1', [id])).rows[0] };
}

/**
 * Every 10 minutes: checks pending domains (giving up after 7 days), issues
 * missing certificates and renews those within 30 days of expiry.
 */
export async function runDomainJobs() {
  const out = { verified: 0, expired: 0, issued: 0, failed: 0 };
  await adminPool.query(
    `UPDATE custom_domains SET status = 'failed', check_error = 'Not verified within ${VERIFY_WINDOW_DAYS} days. Check the TXT record and try again.'
      WHERE status = 'pending' AND created_at < now() - interval '${VERIFY_WINDOW_DAYS} days'`).then((r) => { out.expired = r.rowCount; });
  for (const d of (await adminPool.query("SELECT id FROM custom_domains WHERE status = 'pending'")).rows) {
    if ((await verifyDomain(d.id))?.verified) out.verified++;
  }
  const due = (await adminPool.query(
    `SELECT * FROM custom_domains WHERE status = 'verified'
       AND (cert_status IN ('none', 'failed') OR cert_expires_at < now() + interval '${RENEW_BEFORE_DAYS} days')`)).rows;
  for (const row of due) (await issueCert(row)) === 'issued' ? out.issued++ : out.failed++;
  return out;
}

// Host → business, for branding the sign-in page on a custom domain (cached briefly).
const cache = new Map();
export async function tenantForHost(host) {
  const h = String(host || '').toLowerCase().split(':')[0];
  if (!h) return null;
  const hit = cache.get(h);
  if (hit && hit.at > Date.now() - 30_000) return hit.value;
  const value = (await adminPool.query(
    `SELECT t.name, t.slug FROM custom_domains d JOIN tenants t ON t.id = d.tenant_id
      WHERE d.domain = $1 AND d.status = 'verified' AND d.cert_status = 'issued' AND t.status = 'active' AND t.closed_at IS NULL`, [h])).rows[0] || null;
  cache.set(h, { at: Date.now(), value });
  return value;
}
export const clearHostCache = () => cache.clear();
