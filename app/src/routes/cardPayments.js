// US-502: card terminals and card payments. Pair a terminal to a register;
// the till asks for a payment, the terminal takes the card, the gateway
// confirms by a signed webhook. The sale then refers to the approved payment.
import { Router } from 'express';
import { requirePermission } from '../auth.js';
import { HttpError, audit, badRequest, conflict, notFound, str, tx, uuid, int } from '../http.js';
import { applyGatewayState, gateway, GATEWAY, verifyWebhook } from '../cardGateway.js';

const router = Router();
const SIMULATED = process.env.CARD_GATEWAY_MODE !== 'live';
const view = (r) => ({ id: r.id, status: r.status, amount_cents: Number(r.amount_cents), currency: r.currency, register_id: r.register_id,
  card_brand: r.card_brand, card_last4: r.card_last4, failure_reason: r.failure_reason, sale_id: r.sale_id, gateway_ref: r.gateway_ref,
  created_at: r.created_at, simulated: SIMULATED });

// ---------------------------------------------------------------- terminals

router.get('/terminals', async (req, res) => {
  res.json(await tx(req, async (c) => (await c.query(
    `SELECT t.*, r.name AS register_name, s.name AS store_name FROM card_terminals t
       JOIN registers r ON r.id = t.register_id JOIN stores s ON s.id = t.store_id WHERE t.active ORDER BY s.name, r.name`)).rows));
});

router.post('/terminals', requirePermission('settings.manage'), async (req, res) => {
  const registerId = uuid(req.body?.register_id, 'register_id');
  const code = str(req.body?.registration_code, { field: 'Registration code', required: true, max: 60 }).toLowerCase();
  const out = await tx(req, async (c) => {
    const reg = (await c.query('SELECT * FROM registers WHERE id = $1 AND active', [registerId])).rows[0];
    if (!reg) throw notFound('Register not found');
    if ((await c.query('SELECT 1 FROM card_terminals WHERE register_id = $1 AND active', [registerId])).rowCount) {
      throw conflict('This register already has a card terminal. Remove it first.');
    }
    const label = str(req.body?.label, { field: 'Label', max: 60 }) || `${reg.name} terminal`;
    let reader;
    try { reader = await gateway.registerReader({ registrationCode: code, label }); } catch (err) { throw badRequest(err.message); }
    await c.query('DELETE FROM card_terminals WHERE register_id = $1 AND NOT active', [registerId]);
    const row = (await c.query(
      `INSERT INTO card_terminals (tenant_id, register_id, store_id, gateway, terminal_ref, label, device_type)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6) RETURNING *`,
      [registerId, reg.store_id, GATEWAY, reader.id, label, reader.device_type])).rows[0];
    await audit(c, req, 'card_terminal.paired', 'card_terminal', row.id, { register: reg.name, terminal: reader.id });
    return row;
  });
  res.status(201).json(out);
});

router.delete('/terminals/:id', requirePermission('settings.manage'), async (req, res) => {
  await tx(req, async (c) => {
    const row = (await c.query('UPDATE card_terminals SET active = false WHERE id = $1 AND active RETURNING *', [uuid(req.params.id)])).rows[0];
    if (!row) throw notFound('Terminal not found');
    await audit(c, req, 'card_terminal.removed', 'card_terminal', row.id, { terminal: row.terminal_ref });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- payments

// The till asks the terminal for a card payment.
router.post('/intents', requirePermission('pos.sell'), async (req, res) => {
  const registerId = uuid(req.body?.register_id, 'register_id');
  const amount = int(req.body?.amount_cents, { field: 'Amount', min: 1, max: 1_000_000_000 });
  const out = await tx(req, async (c) => {
    const term = (await c.query('SELECT * FROM card_terminals WHERE register_id = $1 AND active', [registerId])).rows[0];
    if (!term) throw notFound('This register has no card terminal');
    const currency = (await c.query('SELECT currency FROM tenants')).rows[0].currency;
    let pi;
    try {
      pi = await gateway.createIntent({ amount, currency: currency.toLowerCase(), metadata: { register_id: registerId } });
      await gateway.processOnReader(term.terminal_ref, pi.id);
    } catch (err) {
      throw new HttpError(502, `${err.message}. Take another payment method or try again.`);
    }
    return (await c.query(
      `INSERT INTO card_payment_intents (tenant_id, store_id, register_id, terminal_id, gateway_ref, amount_cents, currency, status, created_by)
       VALUES (current_tenant_id(), $1, $2, $3, $4, $5, $6, 'processing', $7) RETURNING *`,
      [term.store_id, registerId, term.id, pi.id, amount, currency, req.auth.memberId])).rows[0];
  });
  res.status(201).json(view(out));
});

// The till polls; if a webhook was missed, the gateway is asked directly.
router.get('/intents/:id', requirePermission('pos.sell'), async (req, res) => {
  let row = await tx(req, async (c) => (await c.query('SELECT * FROM card_payment_intents WHERE id = $1', [uuid(req.params.id)])).rows[0]);
  if (!row) throw notFound('Payment not found');
  if (row.status === 'processing' && req.query.sync === '1') {
    const pi = await gateway.retrieve(row.gateway_ref).catch(() => null);
    if (pi) row = (await applyGatewayState(pi)) || row;
  }
  res.json(view(row));
});

router.post('/intents/:id/cancel', requirePermission('pos.sell'), async (req, res) => {
  const out = await tx(req, async (c) => {
    const row = (await c.query('SELECT * FROM card_payment_intents WHERE id = $1 FOR UPDATE', [uuid(req.params.id)])).rows[0];
    if (!row) throw notFound('Payment not found');
    if (row.status !== 'processing') throw conflict(row.status === 'succeeded' ? 'The card was already charged; complete the sale or refund it' : 'This payment is already finished');
    await gateway.cancel(row.gateway_ref);
    return (await c.query("UPDATE card_payment_intents SET status = 'canceled', failure_reason = 'Canceled at the till', updated_at = now() WHERE id = $1 RETURNING *", [row.id])).rows[0];
  });
  res.json(view(out));
});

// Demo and tests only: the customer presents a card to the simulated terminal.
router.post('/intents/:id/simulate', requirePermission('pos.sell'), async (req, res) => {
  if (!SIMULATED) throw notFound('Not found');
  const row = await tx(req, async (c) => (await c.query('SELECT * FROM card_payment_intents WHERE id = $1', [uuid(req.params.id)])).rows[0]);
  if (!row) throw notFound('Payment not found');
  const outcome = req.body?.outcome === 'decline' ? 'decline' : req.body?.outcome === 'approve' ? 'approve' : undefined;
  try {
    await gateway.presentCard(row.gateway_ref, { outcome, brand: req.body?.brand, last4: req.body?.last4 && String(req.body.last4).slice(-4) });
  } catch (err) {
    throw conflict(err.message);
  }
  const fresh = await tx(req, async (c) => (await c.query('SELECT * FROM card_payment_intents WHERE id = $1', [row.id])).rows[0]);
  res.json(view(fresh));
});

/** Public: the gateway's signed webhook. */
export async function cardWebhook(req, res) {
  if (!verifyWebhook(req.rawBody?.toString('utf8') || '', req.get('stripe-signature'))) {
    return res.status(400).json({ error: 'Invalid signature' });
  }
  const evt = req.body || {};
  if (['payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled'].includes(evt.type) && evt.data?.object?.id) {
    await applyGatewayState(evt.data.object);
  }
  res.json({ received: true });
}

export default router;
