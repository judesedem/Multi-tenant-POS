// US-903: the card acquirer, for payments taken offline. A real build sends
// the stored card token to the acquirer here. The simulated acquirer declines
// references containing DECLINE, and can be switched "down" (tests, demos) to
// show payments waiting for the gateway.
import crypto from 'node:crypto';
import { withAdmin } from './db.js';

export const acquirer = {
  down: false,
  async capture({ reference, amountCents }) {
    if (this.down) throw new Error('The card gateway cannot be reached');
    if (/DECLINE/i.test(reference || '')) return { ok: false, reason: 'The card was declined when the payment was captured' };
    return { ok: true, reference: `MOCK-CARD-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, amountCents };
  },
};

/**
 * Captures pending offline card payments (all businesses, or one sale).
 * Payments that cannot reach the gateway stay pending for the next run.
 */
export async function capturePending({ saleId = null } = {}) {
  return withAdmin(async (client) => {
    const pending = (await client.query(
      `SELECT id, amount_cents, reference FROM payments
        WHERE method = 'card' AND capture_status = 'pending' AND ($1::uuid IS NULL OR sale_id = $1)
        ORDER BY id FOR UPDATE SKIP LOCKED`, [saleId])).rows;
    const out = { captured: 0, failed: 0, waiting: 0 };
    for (const p of pending) {
      try {
        const r = await acquirer.capture({ reference: p.reference, amountCents: p.amount_cents });
        if (r.ok) {
          await client.query(`UPDATE payments SET capture_status = 'captured', captured_at = now(), reference = $2,
                                     capture_attempts = capture_attempts + 1, capture_error = '' WHERE id = $1`, [p.id, r.reference]);
          out.captured++;
        } else {
          await client.query(`UPDATE payments SET capture_status = 'failed', capture_error = $2,
                                     capture_attempts = capture_attempts + 1 WHERE id = $1`, [p.id, r.reason]);
          out.failed++;
        }
      } catch (err) {
        await client.query('UPDATE payments SET capture_attempts = capture_attempts + 1, capture_error = $2 WHERE id = $1', [p.id, err.message]);
        out.waiting++;
      }
    }
    return out;
  });
}
