// Email delivery. With SMTP_URL set (smtps://user:password@host:465) messages go
// through that server; without it they are written to the server log
// (`./build.sh logs`) so a development stack needs no email account.
import nodemailer from 'nodemailer';
import { readSecret } from './secrets.js';

const MAX_OUTBOX = 1000;

// Recent messages, kept in memory so automated tests can read them. Never
// exposed over HTTP.
export const outbox = [];

const url = readSecret('SMTP_URL', { required: false });
const from = process.env.MAIL_FROM || 'TillCloud <no-reply@tillcloud.app>';
let transport = url ? nodemailer.createTransport(url, { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 }) : null;

/** Tests swap in their own transport. */
export function setTransport(t) { transport = t; }

// attachments: [{ filename, contentType, content: Buffer|string }]; headers:
// extra headers such as List-Unsubscribe (US-805).
export async function sendMail({ to, subject, text, attachments = [], headers = {} }) {
  outbox.push({ to, subject, text, attachments, headers, at: new Date() });
  if (outbox.length > MAX_OUTBOX) outbox.shift();
  // Reserved .test addresses (demo and test data) are never sent anywhere.
  if (transport && !/\.test$/i.test(to)) {
    await transport.sendMail({ from, to, subject, text, attachments, headers });
    return;
  }
  const files = attachments.map((a) => `[mail] Attachment: ${a.filename} (${a.contentType}, ${Buffer.byteLength(a.content)} bytes)`).join('\n');
  console.log(`[mail] (not sent) To: ${to}\n[mail] Subject: ${subject}\n${text.replace(/^/gm, '[mail]   ')}${files ? `\n${files}` : ''}`);
}
