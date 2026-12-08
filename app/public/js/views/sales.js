// Sales history, receipts and refunds (US-405, US-407).
import { api, newKey, failedSales, download } from '../api.js';
import { can, currentRegister } from '../state.js';
import {
  esc, money, fmtDateTime, localToday, modal, receiptHtml, printReceipt, receiptSendButtons, wireReceiptSend, toast, errorToast, withApproval, statusBadge,
  formValues,
} from '../ui.js';

export async function render(root) {
  const failed = failedSales();
  root.innerHTML = `
    <div class="row between"><h1>Sales</h1></div>
    ${failed.length ? `<div class="banner warn" style="margin-bottom:1rem">${failed.length} offline sale(s) were rejected when syncing
      (${esc(failed[0].error)}). They are kept on this device for review.</div>` : ''}
    <div data-issues></div>
    <form class="row" data-filter style="margin-bottom:1rem">
      <label class="field"><span>From</span><input type="date" name="from" value="${localToday(-6)}"></label>
      <label class="field"><span>To</span><input type="date" name="to" value="${localToday()}"></label>
      <label class="field"><span>Type</span><select name="kind"><option value="">All</option><option value="sale">Sales</option><option value="refund">Refunds</option></select></label>
      <label class="field grow"><span>Receipt number</span><input type="search" name="q" placeholder="R000123"></label>
      <button class="btn primary" style="align-self:flex-end">Show</button>
    </form>
    <div data-list></div>`;

  // US-903: offline card payments that were not charged (or not yet).
  async function issues() {
    const rows = await api('/sales/payment-issues');
    const el = root.querySelector('[data-issues]');
    el.innerHTML = rows.length ? `<div class="card stack" style="margin-bottom:1rem;border-color:var(--warn)">
      <h2>Payment issues <span class="badge warn">${rows.length}</span></h2>
      <p class="muted small">Card payments taken while offline. "Waiting" ones are charged automatically when the card gateway answers;
        "Not charged" ones need following up with the customer.</p>
      <div class="table-wrap"><table><thead><tr><th>Receipt</th><th>Time</th><th>Store</th><th>Cashier</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows.map((p) => `<tr><td><b>${esc(p.receipt_no)}</b></td><td>${esc(fmtDateTime(p.sold_at))}</td><td>${esc(p.store_name)}</td>
        <td>${esc(p.cashier_name)}</td><td class="num">${money(p.amount_cents)}</td>
        <td>${p.capture_status === 'pending' ? statusBadge('Waiting for gateway', 'warn') : statusBadge('Not charged', 'danger')}
          <div class="muted small">${esc(p.capture_error)}</div></td>
        <td>${p.capture_status === 'failed' && can('sales.refund') ? `<button class="btn sm" data-resolve="${p.id}">Resolve</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div></div>` : '';
    el.querySelectorAll('[data-resolve]').forEach((b) => b.addEventListener('click', () => modal({
      title: 'Resolve payment issue',
      body: `<form class="stack" data-f><label class="field"><span>What happened?</span>
        <input name="note" required maxlength="300" placeholder="e.g. Customer came back and paid cash; written off"></label></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-ok>Resolve</button>',
      onOpen: (m, close) => m.querySelector('[data-ok]').addEventListener('click', async () => {
        const f = m.querySelector('[data-f]');
        if (!f.reportValidity()) return;
        try {
          await api(`/sales/payments/${b.dataset.resolve}/resolve`, { method: 'POST', body: formValues(f) });
          close();
          toast('Resolved', 'ok');
          issues().catch(errorToast);
        } catch (err) { errorToast(err); }
      }),
    })));
  }
  issues().catch(errorToast);

  const form = root.querySelector('[data-filter]');
  async function load() {
    const v = formValues(form);
    const qs = new URLSearchParams(Object.entries(v).filter(([, x]) => x)).toString();
    const list = root.querySelector('[data-list]');
    list.innerHTML = '<div class="empty">Loading…</div>';
    const rows = await api(`/sales?${qs}`);
    const total = rows.reduce((s, r) => s + r.total_cents, 0);
    list.innerHTML = rows.length ? `
      <p class="muted small">${rows.length} transaction(s)${rows.length === 500 ? ' (showing the latest 500)' : ''} · net ${money(total)}</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Receipt</th><th>Time</th><th>Store / register</th><th>Cashier</th><th>Paid by</th><th class="num">Total</th></tr></thead>
        <tbody>${rows.map((r) => `
          <tr class="clickable" data-id="${r.id}">
            <td><b>${esc(r.receipt_no)}</b> ${r.kind === 'refund' ? statusBadge('refund', 'warn') : ''}${r.has_refund ? statusBadge('refunded', '') : ''}${r.offline ? statusBadge('offline', 'brand') : ''}</td>
            <td>${esc(fmtDateTime(r.sold_at))}</td>
            <td>${esc(r.store_name)} · ${esc(r.register_name)}</td>
            <td>${esc(r.cashier_name)}</td>
            <td>${esc((r.methods || '').replace('mobile_money', 'mobile money'))}</td>
            <td class="num">${money(r.total_cents)}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="card empty">No sales in this period.</div>';
  }
  form.addEventListener('submit', (e) => { e.preventDefault(); load().catch(errorToast); });
  root.querySelector('[data-list]').addEventListener('click', (e) => {
    const row = e.target.closest('[data-id]');
    if (row) openSale(row.dataset.id, load);
  });
  await load();
}

async function openSale(id, reload) {
  let sale;
  try { sale = await api(`/sales/${id}`); } catch (err) { return errorToast(err); }
  const refundable = sale.kind === 'sale' && sale.lines.some((l) => l.qty > l.refunded_qty) && can('pos.sell');
  modal({
    title: `${sale.kind === 'refund' ? 'Refund' : 'Sale'} ${sale.receipt_no}`,
    body: `${receiptHtml(sale)}
      ${sale.refunds?.length ? `<p class="muted small" style="margin-top:1rem">Refunds: ${sale.refunds.map((r) => `${esc(r.receipt_no)} (${money(r.total_cents)})`).join(', ')}</p>` : ''}`,
    foot: `<button class="btn" data-print>Print</button>${receiptSendButtons(sale)}${refundable ? '<button class="btn danger" data-refund>Refund items</button>' : ''}<button class="btn primary" data-close>Close</button>`,
    onOpen: (el, close) => {
      el.querySelector('[data-print]').addEventListener('click', () => printReceipt(sale));
      wireReceiptSend(el, sale, { api, download });
      el.querySelector('[data-refund]')?.addEventListener('click', () => { close(); refund(sale, reload); });
    },
  });
}

function refund(sale, reload) {
  const register = currentRegister();
  if (!register) return toast('Choose a register on the Sell screen first', 'error');
  modal({
    title: `Refund from ${sale.receipt_no}`,
    wide: true,
    body: `<form data-f class="stack">
      <div class="table-wrap"><table>
        <thead><tr><th>Item</th><th class="num">Sold</th><th class="num">Already refunded</th><th class="num">Paid per item</th><th>Refund qty</th></tr></thead>
        <tbody>${sale.lines.map((l) => {
          const left = l.qty - l.refunded_qty;
          return `<tr><td>${esc(l.name)}</td><td class="num">${l.qty}</td><td class="num">${l.refunded_qty}</td>
            <td class="num">${money(Math.round(l.total_cents / l.qty))}</td>
            <td><input type="number" min="0" max="${left}" value="0" data-line="${l.id}" ${left ? '' : 'disabled'} style="max-width:90px"></td></tr>`;
        }).join('')}</tbody></table></div>
      <div class="form-grid">
        <label class="field"><span>Refund to</span><select name="method">
          <option value="cash">Cash</option><option value="card">Card</option><option value="mobile_money">Mobile money</option><option value="other">Other</option></select></label>
        <label class="field"><span>Reason</span><select name="reason">
          <option>Damaged item</option><option>Customer changed mind</option><option>Wrong item</option><option>Expired</option><option>Other</option></select></label>
      </div>
      <label class="checkbox"><input type="checkbox" name="restock" checked> Put the returned items back in stock</label>
      <p class="muted small">Refunds are taken from register ${esc(register.name)}. Cashiers need a manager PIN.</p></form>`,
    foot: '<button class="btn" data-close>Cancel</button><button class="btn danger solid" data-go>Refund</button>',
    onOpen: (el, close) => {
      const form = el.querySelector('[data-f]');
      // Damaged or expired goods cannot be sold again.
      form.reason.addEventListener('change', () => {
        form.restock.checked = !['Damaged item', 'Expired'].includes(form.reason.value);
      });
      form.restock.checked = !['Damaged item', 'Expired'].includes(form.reason.value);
      el.querySelector('[data-go]').addEventListener('click', async () => {
      const f = el.querySelector('[data-f]');
      const lines = [...f.querySelectorAll('[data-line]')].map((i) => ({ line_id: i.dataset.line, qty: Number(i.value) || 0 }))
        .filter((l) => l.qty > 0);
      if (!lines.length) return toast('Enter a quantity to refund', 'error');
      const body = { register_id: register.id, lines, method: f.method.value, reason: f.reason.value, restock: f.restock.checked,
        idempotency_key: newKey() };
      try {
        const r = await withApproval((pin) => api(`/sales/${sale.id}/refund`, { method: 'POST', body: { ...body, approval_pin: pin } }), 'this refund');
        close();
        toast(`Refunded ${money(Math.abs(r.total_cents))}`, 'ok');
        modal({
          title: `Refund ${r.receipt_no}`, body: receiptHtml(r),
          foot: '<button class="btn" data-print>Print</button><button class="btn primary" data-close>Done</button>',
          onOpen: (m) => m.querySelector('[data-print]').addEventListener('click', () => printReceipt(r)),
        });
        reload();
      } catch (err) {
        if (err.message !== 'Approval cancelled') errorToast(err);
      }
    });
    },
  });
}
