// Shifts and cash drawer (US-504, US-505, US-506).
import { api } from '../api.js';
import { can, currentRegister, state, tenantKey } from '../state.js';
import { esc, money, toCents, fmtDateTime, toast, errorToast, withApproval, modal, methodName, statusBadge, confirmDialog } from '../ui.js';

export async function render(root) {
  const register = currentRegister();
  if (!register) {
    root.innerHTML = '<div class="card empty">Choose which register this device is on the <a href="#/pos">Sell</a> screen first.</div>';
    return;
  }
  const shift = await api(`/shifts/current?register_id=${register.id}`);
  root.innerHTML = `<h1>Shift · ${esc(register.name)}</h1><div data-current></div>
    ${can('sales.view') ? '<h2 style="margin-top:2rem">Recent shifts</h2><div data-history></div>' : ''}`;
  const cur = root.querySelector('[data-current]');

  if (!shift) {
    cur.innerHTML = `<form class="card" data-open style="max-width:480px">
      <h2>No open shift</h2>
      <label class="field"><span>Opening float (cash counted in the drawer)</span><input type="text" inputmode="decimal" name="float" required></label>
      <div class="row end" style="margin-top:1rem"><button class="btn primary">Open shift</button></div></form>`;
    cur.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const cents = toCents(e.target.float.value);
      if (!(cents >= 0)) return toast('Enter the opening float', 'error');
      try {
        await api('/shifts/open', { method: 'POST', body: { register_id: register.id, opening_float_cents: cents } });
        toast('Shift opened', 'ok');
        render(root);
      } catch (err) { errorToast(err); }
    });
  } else {
    cur.innerHTML = `<div class="grid-2">${summaryCard(shift)}
      <div>
        <form class="card stack" data-move>
          <h2>Cash in / out</h2>
          <div class="form-grid">
            <label class="field"><span>Type</span><select name="type">
              <option value="cash_drop">Cash drop to safe</option><option value="paid_out">Paid out (needs approval)</option><option value="pay_in">Pay in</option></select></label>
            <label class="field"><span>Amount</span><input type="text" inputmode="decimal" name="amount" required></label>
          </div>
          <label class="field"><span>Reason</span><input type="text" name="reason" required placeholder="e.g. cleaning supplies"></label>
          <div class="row end"><button class="btn">Record</button></div>
        </form>
        <form class="card stack" data-close-shift>
          <h2>Close shift</h2>
          <p class="muted small">Count all cash in the drawer. Expected: <b>${money(shift.expected_cash_cents)}</b></p>
          <label class="field"><span>Counted cash</span><input type="text" inputmode="decimal" name="counted" required></label>
          <label class="field"><span>Notes</span><input type="text" name="notes"></label>
          <div class="row end"><button class="btn primary">Close shift</button></div>
        </form>
      </div></div>`;
    cur.querySelector('[data-move]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = { type: f.type.value, amount_cents: toCents(f.amount.value), reason: f.reason.value };
      if (!(body.amount_cents > 0)) return toast('Enter an amount', 'error');
      try {
        await withApproval((pin) => api(`/shifts/${shift.id}/movements`, { method: 'POST', body: { ...body, approval_pin: pin } }), 'this paid-out');
        toast('Recorded', 'ok');
        render(root);
      } catch (err) { if (err.message !== 'Approval cancelled') errorToast(err); }
    });
    cur.querySelector('[data-close-shift]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const counted = toCents(e.target.counted.value);
      if (!(counted >= 0)) return toast('Enter the counted cash', 'error');
      // US-504: the basket being rung up lives on this device.
      const basket = JSON.parse(localStorage.getItem(tenantKey(`basket.${shift.register_id}`)) || 'null');
      if (basket?.lines?.length) return toast('There is a sale in progress on the till. Take payment or void it first.', 'error');
      if (!(await confirmDialog('Close shift?', `Counted ${money(counted)} against expected ${money(shift.expected_cash_cents)}.`))) return;
      try {
        const body = { counted_cash_cents: counted, notes: e.target.notes.value };
        const close = (extra) => api(`/shifts/${shift.id}/close`, { method: 'POST', body: { ...body, ...extra } });
        let closed;
        try {
          closed = await close();
        } catch (err) {
          if (!/on hold/.test(err.message)
            || !(await confirmDialog('Discard held baskets?', err.message, { danger: true, confirmText: 'Discard and close' }))) throw err;
          closed = await close({ discard_held: true });
        }
        modal({ title: 'Shift closed', body: summaryCard(closed), foot: '<button class="btn primary" data-close>Done</button>' });
        render(root);
      } catch (err) { errorToast(err); }
    });
  }

  if (can('sales.view')) {
    const rows = await api('/shifts');
    root.querySelector('[data-history]').innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Opened</th><th>Closed</th><th>Register</th><th>By</th><th class="num">Expected</th><th class="num">Counted</th><th class="num">Variance</th></tr></thead>
      <tbody>${rows.map((s) => `<tr class="clickable" data-s="${s.id}">
        <td>${esc(fmtDateTime(s.opened_at))}</td><td>${s.closed_at ? esc(fmtDateTime(s.closed_at)) : statusBadge('open', 'ok')}</td>
        <td>${esc(s.store_name)} · ${esc(s.register_name)}</td><td>${esc(s.opened_by_name)}</td>
        <td class="num">${s.expected_cash_cents == null ? '' : money(s.expected_cash_cents)}</td>
        <td class="num">${s.counted_cash_cents == null ? '' : money(s.counted_cash_cents)}</td>
        <td class="num">${s.variance_cents == null ? '' : varianceBadge(s.variance_cents)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="card empty">No shifts yet.</div>';
    root.querySelector('[data-history]').addEventListener('click', async (e) => {
      const row = e.target.closest('[data-s]');
      if (!row) return;
      try {
        const s = await api(`/shifts/${row.dataset.s}`);
        modal({ title: 'Shift report', body: summaryCard(s), wide: true, foot: '<button class="btn primary" data-close>Close</button>' });
      } catch (err) { errorToast(err); }
    });
  }
}

function varianceBadge(v) {
  if (v === 0) return statusBadge('balanced', 'ok');
  // US-505: only a difference above the business's limit is flagged.
  const flagged = Math.abs(v) > (state.me.tenant.cash_variance_threshold_cents || 0);
  return statusBadge(`${v > 0 ? 'over' : 'short'} ${money(Math.abs(v))}`, flagged ? 'danger' : 'ok');
}

function summaryCard(s) {
  const moves = s.movements || [];
  return `<div class="card stack">
    <div class="row between"><h2>${esc(s.store_name)} · ${esc(s.register_name)}</h2>${s.closed_at ? statusBadge('closed') : statusBadge('open', 'ok')}</div>
    <p class="muted small">Opened ${esc(fmtDateTime(s.opened_at))} by ${esc(s.opened_by_name)}${s.closed_at ? ` · closed ${esc(fmtDateTime(s.closed_at))} by ${esc(s.closed_by_name || '')}` : ''}</p>
    <table><tbody>
      <tr><td>Sales</td><td class="num">${s.sales_count} · ${money(s.sales_cents)}</td></tr>
      <tr><td>Refunds</td><td class="num">${s.refunds_count} · ${money(s.refunds_cents)}</td></tr>
      ${s.tenders.map((t) => `<tr><td>${methodName(t.method)} (net)</td><td class="num">${money(t.net_cents)}</td></tr>`).join('')}
    </tbody></table>
    <h3>Cash drawer</h3>
    <table><tbody>
      <tr><td>Opening float</td><td class="num">${money(s.opening_float_cents)}</td></tr>
      <tr><td>Cash taken (net of change and cash refunds)</td><td class="num">${money(s.cash_sales_net_cents)}</td></tr>
      ${moves.map((m) => `<tr><td>${m.type === 'pay_in' ? 'Pay in' : m.type === 'paid_out' ? 'Paid out' : 'Cash drop'}: ${esc(m.reason)} <span class="muted small">(${esc(m.created_by_name)})</span></td>
        <td class="num">${m.type === 'pay_in' ? '' : '−'}${money(m.amount_cents)}</td></tr>`).join('')}
      <tr><td><b>Expected in drawer</b></td><td class="num"><b>${money(s.expected_cash_cents)}</b></td></tr>
      ${s.counted_cash_cents != null ? `<tr><td>Counted</td><td class="num">${money(s.counted_cash_cents)}</td></tr>
      <tr><td>Variance</td><td class="num">${varianceBadge(s.variance_cents)}</td></tr>` : ''}
      ${s.late_offline_sales_count ? `<tr><td>Offline sales synced after closing: ${s.late_offline_sales_count}
        <span class="muted small">(cash ${money(s.late_offline_cash_cents)}, in the drawer when it was counted)</span></td><td></td></tr>
      <tr><td>Variance including them</td><td class="num">${varianceBadge(s.variance_with_late_cents)}</td></tr>` : ''}
    </tbody></table>
  </div>`;
}
