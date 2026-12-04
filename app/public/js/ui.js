import { formatMoney } from '/shared/calc.js';
import { state } from './state.js';

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function money(cents, currency = state.me?.tenant?.currency || 'USD') {
  return formatMoney(cents, currency);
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
export function fmtDateTime(v) {
  return v ? new Date(v).toLocaleString(undefined, { timeZone: tz(), dateStyle: 'medium', timeStyle: 'short' }) : '';
}
export function fmtDate(v) {
  return v ? new Date(v).toLocaleDateString(undefined, { timeZone: tz(), dateStyle: 'medium' }) : '';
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
export function receiptHtml(sale) {
  const t = state.me.tenant;
  const cur = t.currency;
  const isRefund = sale.kind === 'refund';
  const lines = sale.lines.map((l) => `
    <div>${esc(l.name)}</div>
    ${(l.modifiers || []).map((m) => `<div>&nbsp;&nbsp;+ ${esc(m.name)}${m.price_cents ? ` (${money(m.price_cents, cur)})` : ''}</div>`).join('')}
    <div class="r"><span>&nbsp;&nbsp;${l.qty} x ${money(l.unit_price_cents, cur)}</span><span>${money(l.qty * l.unit_price_cents, cur)}</span></div>
    ${l.discount_cents ? `<div class="r"><span>&nbsp;&nbsp;Discount</span><span>-${money(Math.abs(l.discount_cents), cur)}</span></div>` : ''}`).join('');
  const taxes = {};
  for (const l of sale.lines) {
    const key = `${l.tax_name || 'Tax'} ${(Number(l.tax_rate) * 100).toFixed(2).replace(/\.?0+$/, '')}%${l.tax_inclusive ? ' incl.' : ''}`;
    taxes[key] = (taxes[key] || 0) + l.tax_cents;
  }
  return `<div class="receipt">
    <div class="c big">${esc(t.receipt_header || t.name)}</div>
    ${t.address ? `<div class="c">${esc(t.address)}</div>` : ''}
    ${t.phone ? `<div class="c">${esc(t.phone)}</div>` : ''}
    <hr>
    <div class="r"><span>${isRefund ? 'REFUND' : 'Receipt'}</span><span>${esc(sale.receipt_no)}</span></div>
    <div class="r"><span>${esc(fmtDateTime(sale.sold_at))}</span><span>${esc(sale.register_name || '')}</span></div>
    <div>Served by ${esc(sale.cashier_name || '')}</div>
    ${sale.customer_name ? `<div>Customer: ${esc(sale.customer_name)}</div>` : ''}
    ${sale.offline_pending ? '<div class="c"><b>OFFLINE: will sync when connected</b></div>' : ''}
    <hr>${lines}<hr>
    <div class="r"><span>Subtotal</span><span>${money(sale.subtotal_cents, cur)}</span></div>
    ${sale.loyalty_discount_cents ? `<div class="r"><span>Points redeemed (${sale.points_redeemed})</span><span>-${money(sale.loyalty_discount_cents, cur)}</span></div>` : ''}
    ${Math.abs(sale.discount_cents) - (sale.loyalty_discount_cents || 0) ? `<div class="r"><span>Discounts</span><span>-${money(Math.abs(sale.discount_cents) - (sale.loyalty_discount_cents || 0), cur)}</span></div>` : ''}
    ${Object.entries(taxes).filter(([, v]) => v).map(([k, v]) => `<div class="r"><span>${esc(k)}</span><span>${money(v, cur)}</span></div>`).join('')}
    <div class="r big"><span>TOTAL</span><span>${money(sale.total_cents, cur)}</span></div>
    <hr>
    ${(sale.payments || []).map((p) => `
      <div class="r"><span>${esc(methodName(p.method))}${p.card_last4 ? ` ${esc(String(p.card_brand || '').toUpperCase())} •••• ${esc(p.card_last4)}`
        : p.reference && !p.reference.startsWith('REFUND') ? ` ${esc(p.reference)}` : ''}${
        p.method === 'card' && (sale.offline_pending || p.capture_status === 'pending') ? ' (charged when online)' : p.capture_status === 'failed' ? ' (NOT CHARGED)' : ''}</span><span>${money(p.amount_cents, cur)}</span></div>
      ${p.change_cents ? `<div class="r"><span>Change</span><span>${money(p.change_cents, cur)}</span></div>` : ''}`).join('')}
    ${sale.note && isRefund ? `<div>Reason: ${esc(sale.note)}</div>` : ''}
    ${sale.customer_name && (sale.points_earned || sale.customer_points != null) ? `<hr>
      ${sale.points_earned ? `<div class="r"><span>Points earned</span><span>${sale.points_earned}</span></div>` : ''}
      ${sale.customer_points != null ? `<div class="r"><span>Points balance</span><span>${sale.customer_points}</span></div>` : ''}` : ''}
    <hr>
    <div class="c">${esc(t.receipt_footer || '')}</div>
  </div>`;
}

export function printReceipt(sale) {
  const area = document.getElementById('print-area');
  area.innerHTML = receiptHtml(sale);
  window.print();
}

export function methodName(m) {
  return { cash: 'Cash', card: 'Card', mobile_money: 'Mobile money', other: 'Other' }[m] || m;
}
