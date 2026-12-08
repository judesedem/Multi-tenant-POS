// US-1204: keep PCI DSS scope minimal. Cards are only ever read by the
// gateway's terminal (or the gateway's hosted fields); TillCloud stores the
// gateway's tokens, the brand and the last four digits. As a safety net:
// requests that contain anything that looks like a card number are refused
// before they reach any handler or database, and logs mask card numbers.

/** Luhn check over a string of digits. */
export function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

// 13–19 digits written as cards are: run together, in groups of four
// (4-4-4-4, up to 19 digits) or Amex's 4-6-5; a whole token, not part of an
// id, a phone number (+…) or a longer number.
const CANDIDATE = /(?<![\w+.\-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?|\d{4}([ -])\d{6}\2\d{5})(?![\w\-])/g;
// Card number prefixes of the major schemes (Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay, Maestro, Verve).
const PREFIX = /^(4|5[1-5]|2[2-7]|3[47]|6011|65|64[4-9]|35|30[0-5]|36|38|62|50|5[6-9]|6[0-9])/;

/** The card-number-like sequences in a text (digits only). */
export function findPans(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(CANDIDATE)) {
    const digits = m[0].replace(/[ -]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && PREFIX.test(digits) && luhn(digits)) out.push({ match: m[0], digits });
  }
  return out;
}
export const containsPan = (text) => findPans(text).length > 0;

/** Masks card numbers, keeping the first six and last four digits (as PCI DSS allows). */
export function maskPans(text) {
  let s = String(text);
  for (const p of findPans(s)) s = s.replace(p.match, `${p.digits.slice(0, 6)}${'*'.repeat(p.digits.length - 10)}${p.digits.slice(-4)}`);
  return s;
}

// Not checked: secrets the person typed (never stored as typed), and fields that
// are long numbers by nature (phone numbers, EAN/UPC barcodes, a barcode typed into search).
const SKIP = /^(password|new_password|current_password|pin|owner_pin|approval_pin|code|token|secret|client_secret|phone|msisdn|barcode|q|external_order_id|csv|logo|device_id)$/;

function walk(value, key, depth = 0) {
  if (depth > 8 || value == null) return null;
  if (typeof value === 'string') return !SKIP.test(key) && containsPan(value) ? key : null;
  if (typeof value === 'number') return !SKIP.test(key) && Number.isSafeInteger(value) && containsPan(String(value)) ? key : null;
  if (Array.isArray(value)) {
    for (const v of value) { const hit = walk(v, key, depth + 1); if (hit) return hit; }
    return null;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { const hit = walk(v, k, depth + 1); if (hit) return hit; }
  }
  return null;
}

/** Express middleware: refuses request bodies and queries containing a card number. */
export function refuseCardNumbers(req, res, next) {
  const field = walk(req.body, '') || walk(req.query, '');
  if (!field) return next();
  console.warn(`[pci] refused a request to ${req.method} ${req.path}: a card number was entered in "${field}"`);
  res.status(400).json({ error: 'Card numbers cannot be entered in TillCloud. Take card payments on the card terminal.', field, card_number_refused: true });
}

/** Masks card numbers in everything written to the logs. */
export function installLogRedaction() {
  if (console.__pciMasked) return;
  for (const level of ['log', 'info', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => original(...args.map((a) => (typeof a === 'string' ? maskPans(a)
      : a instanceof Error ? Object.assign(new Error(maskPans(a.message)), { stack: maskPans(a.stack || ''), code: a.code })
        : a && typeof a === 'object' ? safeJson(a) : a)));
  }
  console.__pciMasked = true;
}
function safeJson(a) {
  try {
    const s = JSON.stringify(a);
    return containsPan(s) ? JSON.parse(maskPans(s)) : a;
  } catch { return a; }
}
