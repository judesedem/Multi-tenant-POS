import { formatMoney } from '/shared/calc.js';
import { state } from './state.js';

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function money(cents, currency = state.me?.tenant?.currency || 'USD') {
  return formatMoney(cents, currency, locale());
}

/** Parse a typed amount ("12.50") into integer minor units. */
export function toCents(value) {
  const n = Number(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

export function fromCents(cents) {
  return ((cents || 0) / 100).toFixed(2);
}

const tz = () => state.me?.tenant?.timezone || undefined;
const locale = () => state.me?.tenant?.locale || undefined;
export function fmtDateTime(v, timeZone = tz()) {
  return v ? new Date(v).toLocaleString(locale(), { timeZone, dateStyle: 'medium', timeStyle: 'short' }) : '';
}
export function fmtDate(v) {
  return v ? new Date(v).toLocaleDateString(locale(), { timeZone: tz(), dateStyle: 'medium' }) : '';
}
/** Today as YYYY-MM-DD in the business's timezone. */
export function localToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString('en-CA', { timeZone: tz() });
}

export function toast(message, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3500);
}

export function errorToast(err) {
  toast(err?.message || 'Something went wrong', 'error');
}

/**
 * Opens a modal. `body` is trusted HTML built with esc(). Returns
 * { el, close, done } where done is a promise resolved with close(value).
 */
export function modal({ title, body, foot = '', wide = false, onOpen }) {
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><h2>${esc(title)}</h2><button class="btn ghost sm" data-close aria-label="Close">✕</button></div>
      <div class="modal-body">${body}</div>
      ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
    </div>`;
  let resolve;
  const done = new Promise((r) => { resolve = r; });
  const close = (value = null) => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
    resolve(value);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(null); };
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop || e.target.closest('[data-close]')) close(null); });
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  const el = backdrop.querySelector('.modal');
  onOpen?.(el, close);
  el.querySelector('input:not([type=hidden]), select, textarea')?.focus();
  return { el, close, done };
}

export function confirmDialog(title, message, { confirmText = 'Confirm', danger = false } = {}) {
  const m = modal({
    title,
    body: `<p>${esc(message)}</p>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger solid' : 'primary'}" data-ok>${esc(confirmText)}</button>`,
    onOpen: (el, close) => el.querySelector('[data-ok]').addEventListener('click', () => close(true)),
  });
  return m.done;
}

/** PIN pad used for till sign-in and manager approvals. Resolves to the PIN or null. */
export function pinPad(title, hint = '') {
  let pin = '';
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'];
  const m = modal({
    title,
    body: `${hint ? `<p class="muted c">${esc(hint)}</p>` : ''}
      <div class="pin-dots" data-dots>&nbsp;</div>
      <div class="pin-pad">${keys.map((k) => `<button class="btn" data-k="${k}">${k}</button>`).join('')}</div>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Enter</button>',
    onOpen: (el, close) => {
      const dots = el.querySelector('[data-dots]');
      const render = () => { dots.innerHTML = pin ? '•'.repeat(pin.length) : '&nbsp;'; };
      const press = (k) => {
        if (k === 'C') pin = '';
        else if (k === '⌫') pin = pin.slice(0, -1);
        else if (/^\d$/.test(k) && pin.length < 6) pin += k;
        render();
      };
      el.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => press(b.dataset.k)));
      el.querySelector('[data-ok]').addEventListener('click', () => pin.length >= 4 && close(pin));
      el.addEventListener('keydown', (e) => {
        if (/^\d$/.test(e.key)) press(e.key);
        else if (e.key === 'Backspace') press('⌫');
        else if (e.key === 'Enter' && pin.length >= 4) close(pin);
      });
      el.tabIndex = -1;
      el.focus();
    },
  });
  return m.done;
}

/**
 * Calls fn(approvalPin). If the server says a manager must approve, asks for a
 * manager PIN and retries once with it (US-205).
 */
export async function withApproval(fn, what = 'this action') {
  try {
    return await fn(undefined);
  } catch (err) {
    if (!err.data?.approval_required) throw err;
    const pin = await pinPad('Manager approval', `A manager must approve ${what}. ${err.message}.`);
    if (!pin) throw new Error('Approval cancelled');
    return fn(pin);
  }
}

export function formValues(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else out[el.name] = el.value;
  }
  return out;
}

export function statusBadge(text, kind) {
  return `<span class="badge ${kind || ''}">${esc(text)}</span>`;
}

/** Renders a receipt for printing and on-screen display (US-407). */
/**
 * US-1005: the receipt as rows, rendered as HTML for the browser's print
 * dialog and sent as-is to the hardware helper, which prints it in ESC/POS.
 * Row shapes: { c: centred, big }, { l, r, big } (left and right), { t: text }, { hr: true }.
 */
export function receiptDoc(sale) {
  const t = state.me.tenant;
  const cur = t.currency;
  const isRefund = sale.kind === 'refund';
  // US-301: the time at the store that made the sale.
  const store = state.me.stores?.find((s) => s.id === (sale.store_id || state.me.registers?.find((r) => r.id === sale.register_id)?.store_id));
  const rows = [{ c: t.receipt_header || t.name, big: true }];
  if (t.address) rows.push({ c: t.address });
  if (t.phone) rows.push({ c: t.phone });
  rows.push({ hr: true }, { l: isRefund ? 'REFUND' : 'Receipt', r: sale.receipt_no }, { l: fmtDateTime(sale.sold_at, store?.timezone || t.timezone), r: sale.register_name || '' },
    { t: `Served by ${sale.cashier_name || ''}` });
  if (sale.customer_name) rows.push({ t: `Customer: ${sale.customer_name}` });
  if (sale.offline_pending) rows.push({ c: 'OFFLINE: will sync when connected', bold: true });
  rows.push({ hr: true });
  for (const l of sale.lines) {
    rows.push({ t: l.name });
    for (const m of l.modifiers || []) rows.push({ t: `  + ${m.name}${m.price_cents ? ` (${money(m.price_cents, cur)})` : ''}` });
    rows.push({ l: `  ${l.qty} x ${money(l.unit_price_cents, cur)}`, r: money(l.qty * l.unit_price_cents, cur) });
    if (l.discount_cents) rows.push({ l: '  Discount', r: `-${money(Math.abs(l.discount_cents), cur)}` });
  }
  const taxes = {};
  for (const l of sale.lines) {
    const key = `${l.tax_name || 'Tax'} ${(Number(l.tax_rate) * 100).toFixed(2).replace(/\.?0+$/, '')}%${l.tax_inclusive ? ' incl.' : ''}`;
    taxes[key] = (taxes[key] || 0) + l.tax_cents;
  }
  rows.push({ hr: true }, { l: 'Subtotal', r: money(sale.subtotal_cents, cur) });
  if (sale.loyalty_discount_cents) rows.push({ l: `Points redeemed (${sale.points_redeemed})`, r: `-${money(sale.loyalty_discount_cents, cur)}` });
  const otherDiscounts = Math.abs(sale.discount_cents) - (sale.loyalty_discount_cents || 0);
  if (otherDiscounts) rows.push({ l: 'Discounts', r: `-${money(otherDiscounts, cur)}` });
  for (const [k, v] of Object.entries(taxes)) if (v) rows.push({ l: k, r: money(v, cur) });
  rows.push({ l: 'TOTAL', r: money(sale.total_cents, cur), big: true }, { hr: true });
  for (const p of sale.payments || []) {
    const detail = p.card_last4 ? ` ${String(p.card_brand || '').toUpperCase()} **** ${p.card_last4}`
      : p.reference && !p.reference.startsWith('REFUND') ? ` ${p.reference}` : '';
    const note = p.method === 'card' && (sale.offline_pending || p.capture_status === 'pending') ? ' (charged when online)'
      : p.capture_status === 'failed' ? ' (NOT CHARGED)' : '';
    rows.push({ l: `${methodName(p.method)}${detail}${note}`, r: money(p.amount_cents, cur) });
    if (p.change_cents) rows.push({ l: 'Change', r: money(p.change_cents, cur) });
  }
  if (sale.note && isRefund) rows.push({ t: `Reason: ${sale.note}` });
  if (sale.customer_name && (sale.points_earned || sale.customer_points != null)) {
    rows.push({ hr: true });
    if (sale.points_earned) rows.push({ l: 'Points earned', r: String(sale.points_earned) });
    if (sale.customer_points != null) rows.push({ l: 'Points balance', r: String(sale.customer_points) });
  }
  rows.push({ hr: true });
  if (t.receipt_footer) rows.push({ c: t.receipt_footer });
  return rows;
}

export function receiptHtml(sale) {
  const logo = state.me.tenant.logo ? `<img class="logo" src="${esc(state.me.tenant.logo)}" alt="" style="display:block;margin:0 auto .5rem;max-width:60%;max-height:80px">` : '';
  return `<div class="receipt">${logo}${receiptDoc(sale).map((row) => {
    if (row.hr) return '<hr>';
    if (row.c !== undefined) return `<div class="c${row.big ? ' big' : ''}">${row.bold ? `<b>${esc(row.c)}</b>` : esc(row.c)}</div>`;
    if (row.l !== undefined) return `<div class="r${row.big ? ' big' : ''}"><span>${esc(row.l).replace(/^ +/, (m) => '&nbsp;'.repeat(m.length))}</span><span>${esc(row.r)}</span></div>`;
    return `<div>${esc(row.t).replace(/^ +/, (m) => '&nbsp;'.repeat(m.length))}</div>`;
  }).join('\n')}</div>`;
}

/**
 * Prints on the receipt printer through the local hardware helper when one is
 * connected (no print dialog); otherwise through the browser's print dialog.
 */
export async function printReceipt(sale, { openDrawer = false } = {}) {
  const { hardware } = await import('./hardware.js');
  if (await hardware.printReceipt(receiptDoc(sale), { openDrawer })) return;
  const area = document.getElementById('print-area');
  area.innerHTML = receiptHtml(sale);
  window.print();
}

export function methodName(m) {
  return { cash: 'Cash', card: 'Card', mobile_money: 'Mobile money', other: 'Other' }[m] || m;
}

/** US-407: send a recorded sale's receipt, or save it as a PDF. */
export function receiptSendButtons(sale) {
  return sale.id && !sale.offline_pending
    ? '<button class="btn" data-rpdf>PDF</button><button class="btn" data-remail>Email</button><button class="btn" data-rsms>SMS</button>' : '';
}
export function wireReceiptSend(el, sale, { api, download }) {
  el.querySelector('[data-rpdf]')?.addEventListener('click', () => download(`/sales/${sale.id}/receipt.pdf`, `${sale.receipt_no}.pdf`).catch(errorToast));
  for (const [selector, field, label] of [['[data-remail]', 'email', 'Email address'], ['[data-rsms]', 'phone', 'Phone number']]) {
    el.querySelector(selector)?.addEventListener('click', async () => {
      const value = prompt(`${label} to send the receipt to:`, (field === 'email' && sale.customer_email) || '');
      if (!value) return;
      try {
        await api(`/sales/${sale.id}/receipt`, { method: 'POST', body: { [field]: value.trim() } });
        toast('Receipt sent', 'ok');
      } catch (err) { errorToast(err); }
    });
  }
}
