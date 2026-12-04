// Simulated SMS delivery (US-705), like the mailer: messages are written to
// the server log and kept in memory for tests. The simulated provider rejects
// numbers too short to be real, which shows up as a failed delivery. Swap
// sendSms for a real gateway (Twilio, Africa's Talking, Hubtel...) before going live.
import crypto from 'node:crypto';

const MAX_OUTBOX = 50;
export const smsOutbox = [];

/** Returns { ref, status: 'delivered' | 'failed', error }. Text over 160 characters goes as several parts. */
export async function sendSms({ to, text }) {
  const digits = String(to).replace(/\D/g, '');
  const ref = `SMS-${crypto.randomBytes(6).toString('hex')}`;
  if (digits.length < 9 || digits.length > 15) return { ref, status: 'failed', error: 'Invalid phone number' };
  smsOutbox.push({ to, text, ref, at: new Date() });
  if (smsOutbox.length > MAX_OUTBOX) smsOutbox.shift();
  console.log(`[sms] (simulated) To: ${to} (${smsParts(text)} part${smsParts(text) === 1 ? '' : 's'})\n[sms]   ${text}`);
  return { ref, status: 'delivered', error: '' };
}

/** Number of SMS parts a message is sent as (GSM-7: 160 alone, 153 per part when split). */
export function smsParts(text) {
  const n = [...String(text)].length;
  return n <= 160 ? 1 : Math.ceil(n / 153);
}
