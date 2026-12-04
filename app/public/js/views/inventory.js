// EP-06: stock on hand per store (US-601), adjustments (US-602), low stock (US-603).
import { api } from '../api.js';
import { state, currentRegister } from '../state.js';
import { esc, money, modal, toast, errorToast, formValues, fmtDateTime } from '../ui.js';
import { helpLink } from '../help.js';

const REASON_LABELS = { opening: 'Opening stock', sale: 'Sale', refund: 'Refund', transfer_out: 'Transfer out', transfer_in: 'Transfer in', online_order: 'Online order' };

export async function render(root, [filter] = []) {
  const stores = state.me.stores;
  let storeId = currentRegister()?.store_id || stores[0]?.id;
  let q = '';
  let lowOnly = filter === 'low';
  let data = null;

  root.innerHTML = `
    <div class="row between"><h1>Inventory ${helpLink('stock-adjustments', 'Stock help')}</h1>
      ${stores.length > 1 ? `<label class="field"><span class="sr-only">Store</span><select data-store>
        ${stores.map((s) => `<option value="${s.id}" ${s.id === storeId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>` : ''}
    </div>
    <div class="kpis" data-kpis></div>
    <div class="row" style="margin-bottom:1rem">
      <input type="search" placeholder="Search name, SKU or barcode" data-q class="grow">
      <label class="checkbox"><input type="checkbox" data-low ${lowOnly ? 'checked' : ''}> Low stock only</label>
      <a class="btn" href="#/stock-counts">Stock counts</a>
      <a class="btn" href="#/stock-transfers">Transfers</a>
      <a class="btn" href="#/purchasing">Purchase orders</a>
    </div>
    <div data-table><div class="empty">Loading…</div></div>`;
  const $ = (s) => root.querySelector(s);

  async function load() {
    try {
      const params = new URLSearchParams({ store_id: storeId });
      if (q) params.set('q', q);
      if (lowOnly) params.set('low', '1');
      data = await api(`/inventory?${params}`);
      draw();
    } catch (err) {
      errorToast(err);
    }
  }

  function draw() {
    const t = data.totals;
    $('[data-kpis]').innerHTML = `
      <div class="kpi"><div class="label">Items tracked</div><div class="value">${t.items}</div></div>
      <div class="kpi"><div class="label">At or below reorder point</div><div class="value ${t.low ? 'text-warn' : ''}">${t.low}</div></div>
      <div class="kpi"><div class="label">Out of stock</div><div class="value ${t.out ? 'text-danger' : ''}">${t.out}</div></div>
      <div class="kpi"><div class="label">Stock value at cost</div><div class="value">${money(t.value_cents)}</div></div>
      ${t.incoming || t.outgoing ? `<div class="kpi"><div class="label">In transit</div><div class="value">${t.incoming} in · ${t.outgoing} out</div>
        <div class="muted small"><a href="#/stock-transfers">Not sellable until received</a></div></div>` : ''}`;
    $('[data-table]').innerHTML = data.rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Product</th><th>SKU</th><th>Category</th><th class="num">On hand</th><th class="num">In transit</th><th class="num">Reorder at</th>
        <th class="num">Reorder qty</th><th class="num">Value</th><th></th></tr></thead>
      <tbody>${data.rows.map((r) => `<tr>
        <td><b>${esc(r.name)}</b>${r.variant_name ? ` <span class="badge">${esc(r.variant_name)}</span>` : ''}</td>
        <td>${esc(r.sku)}</td><td>${esc(r.category_name || '')}</td>
        <td class="num">${r.qty <= 0 ? `<span class="badge danger">${r.qty}</span>`
          : r.low ? `<span class="badge warn">${r.qty} · low</span>` : r.qty}</td>
        <td class="num muted">${r.incoming ? `<span title="On its way here">+${r.incoming}</span>` : ''}${r.incoming && r.outgoing ? ' / ' : ''}${r.outgoing ? `<span title="Sent, not yet received">−${r.outgoing}</span>` : ''}${r.incoming || r.outgoing ? '' : '—'}</td>
        <td class="num muted">${r.reorder_point ?? '—'}</td><td class="num muted">${r.reorder_qty ?? '—'}</td>
        <td class="num">${money(Math.max(r.qty, 0) * r.cost_cents)}</td>
        <td class="row end nowrap"><button class="btn sm" data-adjust="${r.id}">Adjust</button>
          <button class="btn sm ghost" data-history="${r.id}">History</button></td></tr>`).join('')}</tbody></table></div>`
      : `<div class="card empty">${lowOnly ? 'Nothing is at or below its reorder point.'
        : q ? 'No tracked products match.' : 'No products track stock yet. Turn on “Track stock” in Products.'}</div>`;
  }

  function adjust(row) {
    const reasons = Object.entries(data.reasons).filter(([k]) => k !== 'count');
    modal({
      title: `Adjust stock: ${row.name}${row.variant_name ? ` (${row.variant_name})` : ''}`,
      body: `<form class="stack" data-f>
        <p>On hand now: <b>${row.qty}</b> at ${esc(stores.find((s) => s.id === storeId)?.name || '')}</p>
        <div class="chips" role="radiogroup">
          <label class="checkbox"><input type="radio" name="mode" value="change" checked> Record a change</label>
          <label class="checkbox"><input type="radio" name="mode" value="count"> Set counted quantity</label>
        </div>
        <div class="form-grid">
          <label class="field" data-reason><span>Reason</span><select name="reason">
            ${reasons.map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></label>
          <label class="field"><span data-qty-label>Quantity</span><input type="number" name="qty" step="1" required></label>
        </div>
        <label class="field"><span>Note <span class="muted">(supplier invoice, what happened…)</span></span>
          <input type="text" name="note" maxlength="200"></label>
        <p class="muted" data-preview></p>
        <p class="error-text" data-err></p></form>`,
      foot: '<button class="btn" data-close>Cancel</button><button class="btn primary" data-save>Save adjustment</button>',
      onOpen: (el, close) => {
        const f = el.querySelector('[data-f]');
        const preview = () => {
          const v = formValues(f);
          const mode = f.querySelector('[name=mode]:checked').value;
          el.querySelector('[data-reason]').classList.toggle('hidden', mode === 'count');
          el.querySelector('[data-qty-label]').textContent = mode === 'count' ? 'Counted quantity' : 'Quantity';
          const n = Number(v.qty);
          if (v.qty === '' || !Number.isInteger(n)) { el.querySelector('[data-preview]').textContent = ''; return; }
          let after;
          if (mode === 'count') after = n;
          else if (v.reason === 'received') after = row.qty + Math.abs(n);
          else if (['damaged', 'lost', 'returned'].includes(v.reason)) after = row.qty - Math.abs(n);
          else after = row.qty + n;
          const diff = after - row.qty;
          el.querySelector('[data-preview]').textContent =
            `New quantity: ${after} (${diff >= 0 ? '+' : ''}${diff})${v.reason === 'other' && mode === 'change' ? '. Use a minus sign to remove stock.' : ''}`;
        };
        f.addEventListener('input', preview);
        f.addEventListener('change', preview);
        el.querySelector('[data-save]').addEventListener('click', async () => {
          if (!f.reportValidity()) return;
          const v = formValues(f);
          const mode = f.querySelector('[name=mode]:checked').value;
          try {
            const r = await api('/inventory/adjustments', { method: 'POST', body: {
              store_id: storeId, product_id: row.id, mode, reason: v.reason, qty: v.qty, note: v.note } });
            close();
            toast(r.change ? `Stock updated: ${r.before} → ${r.after}` : 'No change: the count matches', 'ok');
            load();
          } catch (err) {
            el.querySelector('[data-err]').textContent = err.message;
          }
        });
      },
    });
  }

  async function history(row) {
    const { el } = modal({
      title: `Stock history: ${row.name}${row.variant_name ? ` (${row.variant_name})` : ''}`,
      wide: true,
      body: '<div data-h class="empty">Loading…</div>',
    });
    try {
      const moves = await api(`/inventory/movements?product_id=${row.id}&store_id=${storeId}`);
      el.querySelector('[data-h]').outerHTML = moves.length ? `<div class="table-wrap"><table>
        <thead><tr><th>When</th><th>What</th><th class="num">Change</th><th class="num">After</th><th>By</th><th>Note</th></tr></thead>
        <tbody>${moves.map((m) => `<tr><td class="nowrap">${fmtDateTime(m.created_at)}</td>
          <td>${esc(REASON_LABELS[m.reason] || data.reasons[m.reason] || m.reason)}${m.receipt_no ? ` <span class="muted small">${esc(m.receipt_no)}</span>` : ''}</td>
          <td class="num ${m.change < 0 ? 'text-danger' : ''}">${m.change > 0 ? '+' : ''}${m.change}</td>
          <td class="num">${m.qty_after}</td><td>${esc(m.member_name || '')}</td><td class="muted small">${esc(m.note)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No stock movements yet.</div>';
    } catch (err) {
      errorToast(err);
    }
  }

  $('[data-store]')?.addEventListener('change', (e) => { storeId = e.target.value; load(); });
  let timer;
  $('[data-q]').addEventListener('input', (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => { q = e.target.value.trim(); load(); }, 250);
  });
  $('[data-low]').addEventListener('change', (e) => { lowOnly = e.target.checked; load(); });
  $('[data-table]').addEventListener('click', (e) => {
    const a = e.target.closest('[data-adjust]');
    const h = e.target.closest('[data-history]');
    if (a) adjust(data.rows.find((r) => r.id === a.dataset.adjust));
    if (h) history(data.rows.find((r) => r.id === h.dataset.history));
  });
  await load();
}
