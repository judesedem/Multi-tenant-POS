// US-503: mobile money. One provider interface; this build ships a simulated
// provider ("mock_momo") that behaves like the real collection APIs: the till
// asks for a payment, the customer approves on their phone, and the provider
// confirms by a signed webhook. Swap MockProvider for a real one (MTN MoMo,
// Telecel Cash, Paystack…) without touching the rest.
//
// Simulated phone numbers: ending 0000 → declined; ending 9999 → the customer
// never answers (the request expires); anything else → approved after a few
// seconds.
import crypto from 'node:crypto';
import { config } from './config.js';
import { withAdmin } from './db.js';

export const PROVIDER = 'mock_momo';
const DELAY_MS = Number(process.env.MOMO_MOCK_DELAY_MS || 2500);
export const EXPIRY_MINUTES = Number(process.env.MOMO_EXPIRY_MINUTES || 5);

const secret = process.env.MOMO_WEBHOOK_SECRET
  || Buffer.from(crypto.hkdfSync('sha256', config.jwtSecret, 'tillcloud', 'momo-webhook', 32)).toString('hex');

export const sign = (body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
export function verifySignature(raw, signature) {
  const expected = Buffer.from(sign(raw));
  const given = Buffer.from(String(signature || ''));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

class MockProvider {
  constructor() { this.requests = new Map(); }

  /** Starts a collection; the outcome arrives later at `callbackUrl`. */
  async requestToPay({ ref, phone, amountCents, currency, callbackUrl }) {
    const digits = phone.replace(/\D/g, '');
    const outcome = digits.endsWith('0000') ? { status: 'failed', reason: 'The customer declined the payment' }
      : digits.endsWith('9999') ? null
        : { status: 'successful' };
    this.requests.set(ref, { status: 'pending', amountCents, currency });
    if (outcome) {
      setTimeout(async () => {
        this.requests.set(ref, { ...this.requests.get(ref), ...outcome });
        const body = JSON.stringify({ provider_ref: ref, status: outcome.status, reason: outcome.reason || '',
          amount_cents: amountCents, currency, event_at: new Date().toISOString() });
        try {
          await fetch(callbackUrl, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Momo-Signature': sign(body) } });
        } catch {
          // A lost webhook is caught by reconciliation, which asks for the status.
        }
      }, DELAY_MS).unref();
    }
    return { accepted: true };
  }

  /** Status lookup used by reconciliation when a webhook never arrived. */
  async getStatus(ref) {
    return this.requests.get(ref) || { status: 'unknown' };
  }
}

export const provider = new MockProvider();

/**
 * Applies a final status to a pending request (from a webhook or a status
 * lookup). Idempotent: anything already final is left alone.
 */
export async function applyStatus(client, providerRef, status, reason = '') {
  if (!['successful', 'failed', 'expired'].includes(status)) return null;
  return (await client.query(
    `UPDATE momo_requests SET status = $2, failure_reason = $3, updated_at = now(),
            confirmed_at = CASE WHEN $2 = 'successful' THEN now() END
      WHERE provider_ref = $1 AND status = 'pending' RETURNING *`, [providerRef, status, reason])).rows[0] || null;
}

/**
 * Reconciliation: asks the provider about requests still pending after a
 * minute (a webhook may have been lost) and expires those nobody answered.
 * Runs for every business; returns how many requests changed.
 */
export async function reconcilePending() {
  return withAdmin(async (client) => {
    const pending = (await client.query(
      `SELECT provider_ref, created_at FROM momo_requests
        WHERE status = 'pending' AND created_at < now() - interval '1 minute'`)).rows;
    let changed = 0;
    for (const r of pending) {
      const s = await provider.getStatus(r.provider_ref);
      if (['successful', 'failed'].includes(s.status)) {
        if (await applyStatus(client, r.provider_ref, s.status, s.reason || '')) changed++;
      } else if (Date.now() - new Date(r.created_at).getTime() > EXPIRY_MINUTES * 60_000) {
        if (await applyStatus(client, r.provider_ref, 'expired', 'The customer did not approve in time')) changed++;
      }
    }
    return changed;
  });
}
