// US-107: custom domains (Settings → Custom domain), and the public branding
// lookup used by the sign-in page on a custom domain.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { audit, badRequest, conflict, notFound, tx, uuid } from '../http.js';
import { CNAME_TARGET, clearHostCache, newToken, normaliseDomain, tenantForHost, txtName, txtValue, verifyDomain } from '../domains.js';

const router = Router();
router.use(requirePermission('settings.manage'));

const MAX_DOMAINS = 3;
const view = (d) => ({
  id: d.id, domain: d.domain, status: d.status, check_error: d.check_error, last_checked_at: d.last_checked_at, verified_at: d.verified_at,
  cert_status: d.cert_status, cert_issued_at: d.cert_issued_at, cert_expires_at: d.cert_expires_at, cert_error: d.cert_error,
  live: d.status === 'verified' && d.cert_status === 'issued',
  url: `https://${d.domain}`,
  records: [
    { type: 'TXT', name: txtName(d.domain), value: txtValue(d.verification_token), purpose: 'Proves you own the domain' },
    { type: 'CNAME', name: d.domain, value: CNAME_TARGET, purpose: 'Sends visitors to TillCloud' },
  ],
});

router.get('/', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query('SELECT * FROM custom_domains ORDER BY created_at')).rows.map(view)));
});

router.post('/', async (req, res) => {
  const domain = normaliseDomain(req.body?.domain);
  const row = await tx(req, async (c) => {
    if ((await c.query('SELECT count(*)::int AS n FROM custom_domains')).rows[0].n >= MAX_DOMAINS) throw badRequest(`You can add up to ${MAX_DOMAINS} domains`);
    try {
      const r = (await c.query(
        'INSERT INTO custom_domains (tenant_id, domain, verification_token) VALUES (current_tenant_id(), $1, $2) RETURNING *', [domain, newToken()])).rows[0];
      await audit(c, req, 'domain.added', 'custom_domain', r.id, { domain });
      return r;
    } catch (err) {
      if (err.code === '23505') throw conflict('That domain is already in use on TillCloud');
      throw err;
    }
  });
  res.status(201).json(view(row));
});

// Checks DNS now (the background job also checks every 10 minutes).
router.post('/:id/verify', async (req, res) => {
  const id = uuid(req.params.id);
  const mine = await tx(req, async (c) => (await c.query('SELECT status FROM custom_domains WHERE id = $1', [id])).rows[0]);
  if (!mine) throw notFound('Domain not found');
  // A domain that timed out can be checked again.
  if (mine.status === 'failed') await tx(req, (c) => c.query("UPDATE custom_domains SET status = 'pending', created_at = now() WHERE id = $1", [id]));
  const r = await verifyDomain(id);
  clearHostCache();
  const row = await tx(req, async (c) => {
    const d = (await c.query('SELECT * FROM custom_domains WHERE id = $1', [id])).rows[0];
    if (r.verified && mine.status !== 'verified') await audit(c, req, 'domain.verified', 'custom_domain', id, { domain: d.domain });
    return d;
  });
  res.json({ ...view(row), cname_ok: r.cname_ok });
});

router.delete('/:id', async (req, res) => {
  const id = uuid(req.params.id);
  await tx(req, async (c) => {
    const d = (await c.query('DELETE FROM custom_domains WHERE id = $1 RETURNING domain', [id])).rows[0];
    if (!d) throw notFound('Domain not found');
    await audit(c, req, 'domain.removed', 'custom_domain', id, { domain: d.domain });
  });
  clearHostCache();
  res.status(204).end();
});

export default router;

/** Public: which business owns the domain this page was loaded from (if any). */
export async function branding(req, res) {
  const t = await tenantForHost(req.get('host'));
  res.json(t ? { business: t.name, slug: t.slug } : { business: null });
}
