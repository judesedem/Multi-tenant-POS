// US-503: mobile money requests from the till, their status, the signed
// provider webhook, and the reconciliation view.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requirePermission } from '../auth.js';
import { withAdmin } from '../db.js';
import { HttpError, audit, badRequest, int, notFound, str, tx, uuid } from '../http.js';
import { PROVIDER, applyStatus, provider, reconcilePending, verifySignature } from '../momo.js';

const router = Router();
const NETWORKS = ['MTN', 'Telecel', 'AirtelTigo', 'M-Pesa', 'Airtel', 'Other'];

// The till asks the customer's phone for the amount.
router.post('/requests', requirePermission('pos.sell'), async (req, res) => {
  const registerId = uuid(req.body?.register_id, 'register_id');
  const amount = int(req.body?.amount_cents, { field: 'Amount', min: 1, max: 1_000_000_000 });
  const phone = str(req.body?.phone, { field: 'Phone number', required: true, max: 30 });
  if (phone.replace(/\D/g, '').length < 9) throw badRequest('Enter the customer\'s full mobile money number');
  const network = NETWORKS.includes(req.body?.network) ? req.body.network : 'Other';
  const row = await tx(req, async (c) => {
    const reg = (await c.query('SELECT store_id FROM registers WHERE id = $1 AND active', [registerId])).rows[0];
    if (!reg) throw notFound('Register not found');
    const { currency } = (await c.query('SELECT currency FROM tenants')).rows[0];
    const ref = `MOMO-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const r = (await c.query(
      `INSERT INTO momo_requests (tenant_id, store_id, register_id, provider, network, provider_ref, phone, amount_cents, currency, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [reg.store_id, registerId, PROVIDER, network, ref, phone, amount, currency, req.auth.memberId])).rows[0];
    await audit(c, req, 'momo.requested', 'momo_request', r.id, { amount_cents: amount, network, ref });
    return r;
  });
  // The provider calls back on this server's own address, never one taken from the request.
  const callbackUrl = `http://127.0.0.1:${req.socket.localPort}/api/webhooks/momo`;
  try {
    await provider.requestToPay({ ref: row.provider_ref, phone, amountCents: amount, currency: row.currency, callbackUrl });
  } catch {
    await tx(req, (c) => applyStatus(c, row.provider_ref, 'failed', 'The mobile money provider could not be reached'));
    throw new HttpError(502, 'The mobile money provider could not be reached. Try again or take another payment method.');
  }
  res.status(201).json(row);
});

// The till polls this while the customer approves on their phone.
router.get('/requests/:id', async (req, res) => {
  const id = uuid(req.params.id);
  const row = await tx(req, async (c) => (await c.query('SELECT * FROM momo_requests WHERE id = $1', [id])).rows[0]);
  if (!row) throw notFound('Payment request not found');
  res.json(row);
});

// Reconciliation (US-503): every request with what became of it, and mobile
// money payments taken without a confirmed request (typed-in references).
router.get('/reconciliation', requirePermission('reports.view'), async (req, res) => {
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 7 * 86_400_000);
  const to = req.query.to ? new Date(`${req.query.to}T23:59:59.999Z`) : new Date();
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw badRequest('Choose valid dates');
  res.json(await tx(req, async (c) => {
    const requests = (await c.query(
      `SELECT r.*, s.receipt_no, st.name AS store_name, u.full_name AS cashier_name,
              CASE WHEN r.status = 'successful' AND r.sale_id IS NOT NULL THEN 'matched'
                   WHEN r.status = 'successful' THEN 'paid_no_sale'
                   ELSE r.status END AS outcome
         FROM momo_requests r JOIN stores st ON st.id = r.store_id
         LEFT JOIN sales s ON s.id = r.sale_id
         LEFT JOIN memberships m ON m.id = r.created_by LEFT JOIN users u ON u.id = m.user_id
        WHERE r.created_at BETWEEN $1 AND $2 ORDER BY r.created_at DESC LIMIT 500`, [from, to])).rows;
    const manual = (await c.query(
      `SELECT p.amount_cents, p.reference, s.receipt_no, s.sold_at, s.offline
         FROM payments p JOIN sales s ON s.id = p.sale_id
        WHERE p.method = 'mobile_money' AND p.momo_request_id IS NULL AND p.amount_cents > 0
          AND s.sold_at BETWEEN $1 AND $2 ORDER BY s.sold_at DESC LIMIT 500`, [from, to])).rows;
    const sum = (rows) => rows.reduce((s, r) => s + r.amount_cents, 0);
    const by = (o) => requests.filter((r) => r.outcome === o);
    return {
      totals: {
        matched_cents: sum(by('matched')), matched: by('matched').length,
        paid_no_sale_cents: sum(by('paid_no_sale')), paid_no_sale: by('paid_no_sale').length,
        pending: by('pending').length, failed: by('failed').length, expired: by('expired').length,
        manual_cents: sum(manual), manual: manual.length,
      },
      requests, manual,
    };
  }));
});

router.post('/reconcile', requirePermission('reports.view'), async (_req, res) => {
  res.json({ changed: await reconcilePending() });
});

export default router;

/**
 * The provider's webhook (no sign-in: authenticated by its HMAC signature).
 * Every delivery is logged; repeats and late deliveries are harmless.
 */
export async function momoWebhook(req, res) {
  const raw = req.rawBody?.toString('utf8') || '';
  const ok = verifySignature(raw, req.get('X-Momo-Signature'));
  const body = req.body || {};
  const ref = String(body.provider_ref || '').slice(0, 100);
  await withAdmin(async (client) => {
    const r = (await client.query('SELECT tenant_id FROM momo_requests WHERE provider_ref = $1', [ref])).rows[0];
    await client.query(
      `INSERT INTO momo_webhook_events (tenant_id, provider_ref, status, payload, signature_ok) VALUES ($1, $2, $3, $4, $5)`,
      [r?.tenant_id || null, ref, String(body.status || '').slice(0, 20), body, ok]);
    if (ok && r) await applyStatus(client, ref, String(body.status), String(body.reason || '').slice(0, 200));
  });
  if (!ok) return res.status(401).json({ error: 'Bad signature' });
  res.json({ received: true });
}
