// US-502: card payments through a payment gateway, card present. Modelled on
// Stripe Terminal: a reader is paired to a register; the till creates a
// payment intent for the amount and hands it to the reader; the customer taps
// or inserts the card; the gateway tells us the outcome by a signed webhook
// (the till can also ask). Only the gateway's references, the brand and the
// last four digits come back to us; card numbers never do (US-1204).
//
// This build ships a simulated gateway with the same shape as the real API.
// Simulated cards: the reader approves unless told otherwise; amounts ending
// in 13 cents are declined ("insufficient funds") so demos can show a decline.
import crypto from 'node:crypto';
import { config } from './config.js';
import { adminPool } from './db.js';

export const GATEWAY = 'stripe';
const secret = process.env.CARD_WEBHOOK_SECRET
  || Buffer.from(crypto.hkdfSync('sha256', config.jwtSecret, 'tillcloud', 'card-webhook', 32)).toString('hex');
const TOLERANCE_SECONDS = 300;

/** Stripe-style signature header: t=<unix>,v1=<hmac(t.body)>. */
export function signWebhook(raw, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
}
export function verifyWebhook(raw, header, now = Date.now()) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')));
  const t = Number(parts.t);
  if (!t || Math.abs(now / 1000 - t) > TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(signWebhook(raw, t).split('v1=')[1]);
  const given = Buffer.from(String(parts.v1 || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const id = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;

/** The simulated gateway. Replace with calls to the real API (same methods). */
export const gateway = {
  intents: new Map(),
  readers: new Map(),
  refunds: [],
  delivered: [],
  down: false,
  /** Where webhooks go; the server sets it to itself. */
  webhookUrl: null,

  async registerReader({ registrationCode, label }) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    if (!/^[a-z]+-[a-z]+-[a-z]+$/.test(registrationCode)) throw new Error('That registration code is not valid. Read it from the terminal screen (three words).');
    const reader = { id: id('tmr'), label, device_type: 'bbpos_wisepos_e', status: 'online', next: null };
    this.readers.set(reader.id, reader);
    return reader;
  },
  async createIntent({ amount, currency, metadata }) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    const pi = { id: id('pi'), amount, currency, status: 'requires_payment_method', metadata, charges: [] };
    this.intents.set(pi.id, pi);
    return pi;
  },
  async processOnReader(readerId, intentId) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    const reader = this.readers.get(readerId);
    if (!reader) throw new Error('The terminal is not registered with the gateway');
    const pi = this.intents.get(intentId);
    pi.status = 'processing';
    pi.reader = readerId;
    return pi;
  },
  /** The customer presents a card (the demo button, or a test). */
  async presentCard(intentId, { outcome, brand = 'visa', last4 = '4242' } = {}) {
    const pi = this.intents.get(intentId);
    if (!pi || pi.status !== 'processing') throw new Error('That payment is not waiting for a card');
    const decline = outcome ? outcome === 'decline' : pi.amount % 100 === 13;
    if (decline) {
      pi.status = 'requires_payment_method';
      pi.last_payment_error = { code: 'card_declined', message: 'The card was declined (insufficient funds)' };
      await this.notify('payment_intent.payment_failed', pi);
    } else {
      pi.status = 'succeeded';
      pi.payment_method = id('pm');
      pi.card = { brand, last4 };
      await this.notify('payment_intent.succeeded', pi);
    }
    return pi;
  },
  async cancel(intentId) {
    const pi = this.intents.get(intentId);
    if (pi && pi.status !== 'succeeded') pi.status = 'canceled';
    return pi;
  },
  // idempotencyKey, as Stripe takes one: the same key returns the first refund.
  async refund(intentId, { idempotencyKey = null } = {}) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    const prior = idempotencyKey && this.refunds.find((r) => r.idempotency_key === idempotencyKey);
    if (prior) return prior;
    const pi = this.intents.get(intentId);
    if (!pi || pi.status !== 'succeeded') throw new Error('Only a completed payment can be refunded');
    const re = { id: id('re'), payment_intent: intentId, amount: pi.amount, status: 'succeeded', idempotency_key: idempotencyKey };
    this.refunds.push(re);
    return re;
  },
  async retrieve(intentId) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    return this.intents.get(intentId) || null;
  },
  async notify(type, pi) {
    const raw = JSON.stringify({ id: id('evt'), type, data: { object: {
      id: pi.id, amount: pi.amount, currency: pi.currency, status: pi.status, payment_method: pi.payment_method || null,
      card: pi.card || null, last_payment_error: pi.last_payment_error || null, metadata: pi.metadata } } });
    this.delivered.push(type);
    if (!this.webhookUrl) return;
    await fetch(this.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signWebhook(raw) }, body: raw })
      .catch((err) => console.error('[cards] webhook delivery failed', err.message));
  },
};

/** Applies the gateway's view of a payment to our intent row. Idempotent. */
export async function applyGatewayState(obj) {
  const row = (await adminPool.query('SELECT * FROM card_payment_intents WHERE gateway_ref = $1', [obj.id])).rows[0];
  if (!row || !['processing', 'failed'].includes(row.status)) return row || null;
  if (obj.status === 'succeeded') {
    const last4 = String(obj.card?.last4 || '').replace(/\D/g, '').slice(-4);
    return (await adminPool.query(
      `UPDATE card_payment_intents SET status = 'succeeded', card_brand = $2, card_last4 = $3, payment_method = $4, failure_reason = '', updated_at = now()
        WHERE id = $1 RETURNING *`, [row.id, String(obj.card?.brand || ''), last4.length === 4 ? last4 : '', String(obj.payment_method || '')])).rows[0];
  }
  if (obj.last_payment_error || obj.status === 'canceled') {
    return (await adminPool.query(
      "UPDATE card_payment_intents SET status = $2, failure_reason = $3, updated_at = now() WHERE id = $1 RETURNING *",
      [row.id, obj.status === 'canceled' ? 'canceled' : 'failed', String(obj.last_payment_error?.message || 'Canceled')])).rows[0];
  }
  return row;
}

/**
 * A card was charged but no sale was made with it (the till closed, the sale
 * was abandoned): refund it after 30 minutes so nobody pays for nothing.
 */
export const REFUND_CLAIM_SECONDS = 120;
export const refundKey = (intentId) => `tillcloud-orphan-refund-${intentId}`;

export async function refundOrphans(minutes = 30) {
  // F10: claim first, in one statement. A sale holding the intent (FOR UPDATE)
  // is skipped; a sale that comes after sees 'refunding' and is refused. A
  // claim left by a run that stopped is taken over after REFUND_CLAIM_SECONDS
  // and retried with the same key, so the gateway never refunds twice. A claim
  // is never handed back to 'succeeded': the money may already be on its way back.
  const rows = (await adminPool.query(
    `UPDATE card_payment_intents i SET status = 'refunding', updated_at = now()
       FROM (SELECT id FROM card_payment_intents
              WHERE sale_id IS NULL
                AND (status = 'succeeded' AND updated_at < now() - make_interval(mins => $1)
                     OR status = 'refunding' AND updated_at < now() - make_interval(secs => $2))
              ORDER BY updated_at LIMIT 100 FOR UPDATE SKIP LOCKED) due
      WHERE i.id = due.id RETURNING i.*`, [minutes, REFUND_CLAIM_SECONDS])).rows;
  let refunded = 0;
  for (const r of rows) {
    try {
      await gateway.refund(r.gateway_ref, { idempotencyKey: refundKey(r.id) });
      await adminPool.query("UPDATE card_payment_intents SET status = 'refunded', failure_reason = 'No sale was completed; refunded automatically', updated_at = now() WHERE id = $1 AND status = 'refunding'", [r.id]);
      refunded++;
    } catch (err) {
      console.error('[cards] refund failed', r.gateway_ref, err.message);
    }
  }
  return refunded;
}
