// Simulated email delivery for the MVP: messages are written to the server log
// (`./build.sh logs`) instead of being sent. Swap sendMail for a real provider
// (SMTP, SES, Postmark...) before going live.
const MAX_OUTBOX = 50;

// Recent messages, kept in memory so automated tests can read them. Never
// exposed over HTTP.
export const outbox = [];

// attachments: [{ filename, contentType, content: Buffer|string }]; headers:
// extra headers such as List-Unsubscribe (US-805).
export async function sendMail({ to, subject, text, attachments = [], headers = {} }) {
  outbox.push({ to, subject, text, attachments, headers, at: new Date() });
  if (outbox.length > MAX_OUTBOX) outbox.shift();
  const files = attachments.map((a) => `[mail] Attachment: ${a.filename} (${a.contentType}, ${Buffer.byteLength(a.content)} bytes)`).join('\n');
  console.log(`[mail] (simulated) To: ${to}\n[mail] Subject: ${subject}\n${text.replace(/^/gm, '[mail]   ')}${files ? `\n${files}` : ''}`);
}
