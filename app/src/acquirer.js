// US-903: the card acquirer, for payments taken offline. A real build sends
// the stored card token to the acquirer here. The simulated acquirer declines
// references containing DECLINE, and can be switched "down" (tests, demos) to
// show payments waiting for the gateway.
import crypto from 'node:crypto';
import { adminPool } from './db.js';

export const acquirer = {
  down: false,
  // Captures already made, by idempotency key, as a real acquirer keeps them:
  // a retry with the same key gets the first result and charges nothing more.
  captures: new Map(),
  charged: 0,
  async capture({ reference, amountCents, idempotencyKey }) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    if (idempotencyKey && this.captures.has(idempotencyKey)) return this.captures.get(idempotencyKey);
    const result = /DECLINE/i.test(reference || '')
      ? { ok: false, reason: 'The card was declined when the payment was captured' }
      : { ok: true, reference: `MOCK-CARD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, amountCents };
    if (result.ok) this.charged++;
    if (idempotencyKey) this.captures.set(idempotencyKey, result);
    return result;
  },
};

// F5 (docs/failure-analysis.md): no transaction is open while the acquirer
// is called. A capture used to run inside the transaction that recorded its
// result: if that commit failed after the card was charged, the payment stayed
// pending and was charged again on the next run.
export const CAPTURE_LEASE_SECONDS = 120;

/** The idempotency key the acquirer gets for a payment: the same on every retry. */
export const captureKey = (paymentId) => `tillcloud-payment-${paymentId}`;

/**
 * Captures pending offline card payments (all businesses, or one sale).
 * Payments that cannot reach the gateway stay pending for the next run.
 */
export async function capturePending({ saleId = null } = {}) {
  // Claim in one statement: a lease, so another run or instance leaves them alone.
  const pending = (await adminPool.query(
    `UPDATE payments p SET capture_lease_until = now() + make_interval(secs => $2), capture_attempts = p.capture_attempts + 1
       FROM (SELECT id FROM payments
              WHERE method = 'card' AND capture_status = 'pending' AND ($1::uuid IS NULL OR sale_id = $1)
                AND (capture_lease_until IS NULL OR capture_lease_until < now())
              ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED) due
      WHERE p.id = due.id
      RETURNING p.id, p.amount_cents, p.reference`, [saleId, CAPTURE_LEASE_SECONDS])).rows;
  const out = { captured: 0, failed: 0, waiting: 0 };
  for (const p of pending) {
    let r;
    try {
      r = await acquirer.capture({ reference: p.reference, amountCents: p.amount_cents, idempotencyKey: captureKey(p.id) });
    } catch (err) {
      await adminPool.query('UPDATE payments SET capture_error = $2, capture_lease_until = NULL WHERE id = $1', [p.id, err.message]);
      out.waiting++;
      continue;
    }
    if (r.ok) {
      await adminPool.query(`UPDATE payments SET capture_status = 'captured', captured_at = now(), reference = $2, capture_error = '',
                                   capture_lease_until = NULL WHERE id = $1 AND capture_status = 'pending'`, [p.id, r.reference]);
      out.captured++;
    } else {
      await adminPool.query(`UPDATE payments SET capture_status = 'failed', capture_error = $2, capture_lease_until = NULL
                              WHERE id = $1 AND capture_status = 'pending'`, [p.id, r.reason]);
      out.failed++;
    }
  }
  return out;
}
